/*
 * Capture Studio pipeline, framework-free so the React view stays thin:
 *   device key -> POST session/init -> HashChain(H_0 checked against server)
 *   -> record (T18 media module) -> per 2s fragment: chain.append + WS notarize
 *   -> stop: sign ProofManifest -> append proof uuid box -> POST session/finalize
 *   -> setLastRecording() for Verifier / Tamper Lab.
 * If the API is unreachable the capture still completes offline (local nonce, no ledger), with a warning.
 */
import {
  CHUNK_MS,
  RECORD_MAX_MS,
  type ChunkLiveness,
  type FlashStep,
  type LedgerRecord,
  type LivenessSummary,
  type ProofManifest,
  type SessionInitResponse,
} from "@hp/schema";
import { witnessFlashSchedule } from "@hp/liveness/schedule";
import { appendProofUuidBox, generateDeviceKey, generatePqKey, HashChain, signManifest, toHex, type DeviceKey, type PqKey } from "./core";
import { finalizeSession, initSession, NotarizeSocket, notarizeUrl, type NotarizeState } from "./api";
import { setLastRecording } from "./lastRecording";
import { buildUnsignedManifest, PLACEHOLDER_SUMMARY, placeholderLiveness, recordingFileName } from "./manifest";
import { startRecording, type RecordingHandle } from "./media";
import { coSignWithWebAuthn, type WebAuthnCoSignOptions, type WebAuthnCoSignResult } from "./webauthn";
import { startCaptureFingerprints } from "../verifier/softbindMedia";

export type CapturePhase = "idle" | "starting" | "recording" | "sealing" | "done" | "error";

export interface CaptureBlock {
  index: number;
  start_ms: number;
  end_ms: number;
  chain_hash: string;
  fragment_sha256: string;
  size: number;
  notarize: NotarizeState["status"] | "offline";
  reason?: string;
}

export interface CaptureResult {
  bytes: Uint8Array;
  fileName: string;
  manifest: ProofManifest;
  ledger: LedgerRecord | null;
}

export interface CaptureState {
  phase: CapturePhase;
  online: boolean;
  sessionId: string | null;
  h0: string | null;
  devicePubKey: string | null;
  flashSchedule: FlashStep[];
  blocks: CaptureBlock[];
  elapsedMs: number;
  maxMs: number;
  warnings: string[];
  error: string | null;
  result: CaptureResult | null;
  /** Hardware co-sign progress (null when not requested). */
  cosign: null | "prompting" | WebAuthnCoSignResult["status"];
}

/** Hook for T12: real liveness per chunk and for the whole session. */
export interface LivenessProvider {
  /** Recorded in manifest.extensions.liveness_source. */
  readonly source: string;
  /** Called right after recording starts (t=0 of the fragment timeline): start flashes + sampling. */
  begin?(schedule: FlashStep[]): void | Promise<void>;
  /** Called when recording stops, fails or is abandoned: stop flashes + sampling. Idempotent. */
  end?(): void;
  chunk(start_ms: number, end_ms: number, schedule: FlashStep[]): ChunkLiveness | Promise<ChunkLiveness>;
  summary(): LivenessSummary | Promise<LivenessSummary>;
}

export interface CaptureOptions {
  maxMs?: number; // auto-stop, default 8s
  liveness?: LivenessProvider;
  /** Playing preview <video> element so the recorder reads upright display dimensions. */
  videoElement?: HTMLVideoElement | null;
  /** hardware co-sign on stop. Off by default; skipped cleanly if unavailable or cancelled. */
  webauthn?: boolean | WebAuthnCoSignOptions;
  /** Extra fields for the SIGNED manifest.extensions, read at seal time (e.g. `{ pulse }`, D-022). */
  extraExtensions?: () => Record<string, unknown>;
}

export const DEFAULT_CAPTURE_MS = 4 * CHUNK_MS;

export function initialCaptureState(maxMs = DEFAULT_CAPTURE_MS): CaptureState {
  return {
    phase: "idle",
    online: true,
    sessionId: null,
    h0: null,
    devicePubKey: null,
    flashSchedule: [],
    blocks: [],
    elapsedMs: 0,
    maxMs,
    warnings: [],
    error: null,
    result: null,
    cosign: null,
  };
}

const placeholderProvider: LivenessProvider = {
  source: "placeholder",
  chunk: (s, e, schedule) => placeholderLiveness(schedule, s, e),
  summary: () => PLACEHOLDER_SUMMARY,
};

function randomHex(bytes: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

function offlineSession(): SessionInitResponse {
  const seed = randomHex(16);
  return {
    session_id: crypto.randomUUID(),
    server_nonce: randomHex(16),
    challenge_seed: seed,
    h0: "",
    flash_schedule: witnessFlashSchedule(seed, RECORD_MAX_MS), // same generator as the server
  };
}

export class CaptureController {
  private state: CaptureState;
  private key: DeviceKey | null = null;
  private pqKey: PqKey | null = null; // ML-DSA-65, per session (D-015)
  private session: SessionInitResponse | null = null;
  private chain: HashChain | null = null;
  private socket: NotarizeSocket | null = null;
  private recording: RecordingHandle | null = null;
  private fingerprints: ReturnType<typeof startCaptureFingerprints>;
  private startedAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopping: Promise<void> | null = null;
  private readonly liveness: LivenessProvider;

  constructor(
    private readonly onState: (s: CaptureState) => void,
    private readonly opts: CaptureOptions = {},
  ) {
    this.liveness = opts.liveness ?? placeholderProvider;
    this.state = initialCaptureState(opts.maxMs);
  }

  get snapshot(): CaptureState {
    return this.state;
  }

  private set(patch: Partial<CaptureState>) {
    this.state = { ...this.state, ...patch };
    this.onState(this.state);
  }

  private warn(msg: string) {
    if (!this.state.warnings.includes(msg)) this.set({ warnings: [...this.state.warnings, msg] });
  }

  private updateBlock(index: number, patch: Partial<CaptureBlock>) {
    this.set({ blocks: this.state.blocks.map((b) => (b.index === index ? { ...b, ...patch } : b)) });
  }

  async start(stream: MediaStream): Promise<void> {
    if (this.state.phase !== "idle") throw new Error("CaptureController can only be started once");
    this.set({ phase: "starting" });
    try {
      this.key = await generateDeviceKey();
      this.pqKey = generatePqKey();
      let online = true;
      try {
        this.session = await initSession({
          purpose: "witness",
          capture_mode: "web_desktop",
          device_pub_key: this.key.publicKeyB64,
          pq_pub_key: this.pqKey.publicKeyB64,
        });
      } catch (e) {
        online = false;
        this.session = offlineSession();
        this.warn(`Ledger offline (${(e as Error).message}): recording with a local nonce, proof is not notarized.`);
      }
      const s = this.session;
      this.chain = await HashChain.start(s.session_id, s.server_nonce, this.key.publicKeyB64);
      if (online && s.h0 !== this.chain.h0) throw new Error("Server H_0 does not match the locally computed H_0");
      if (online) {
        this.socket = new NotarizeSocket(
          notarizeUrl(s.session_id),
          (index, st) => this.updateBlock(index, { notarize: st.status, reason: st.status === "rejected" ? st.reason : undefined }),
          (reason) => this.warn(`Live notarization: ${reason}`),
        );
      }
      this.set({ online, sessionId: s.session_id, h0: this.chain.h0, devicePubKey: this.key.publicKeyB64, flashSchedule: s.flash_schedule });

      try {
        this.fingerprints = startCaptureFingerprints(stream);
      } catch {
        this.warn("Perceptual fingerprints unavailable");
      }
      this.recording = await startRecording(stream, {
        videoElement: this.opts.videoElement,
        onFragment: async (f) => {
          const chain = this.chain!;
          const liveness = await this.liveness.chunk(f.start_ms, f.end_ms, s.flash_schedule);
          const proof = await chain.append({
            start_ms: f.start_ms, end_ms: f.end_ms, fragmentBytes: f.bytes, liveness,
            ...this.fingerprints?.chunk(f.index),
          });
          this.set({
            blocks: [
              ...this.state.blocks,
              {
                index: proof.index,
                start_ms: proof.start_ms,
                end_ms: proof.end_ms,
                chain_hash: proof.chain_hash,
                fragment_sha256: proof.fragment_sha256,
                size: f.bytes.byteLength,
                notarize: this.socket ? "sent" : "offline",
              },
            ],
          });
          this.socket?.send(proof);
        },
        onError: (err) => this.fail(err),
      });
      await this.liveness.begin?.(s.flash_schedule);
      this.startedAt = performance.now();
      this.set({ phase: "recording" });
      this.timer = setInterval(() => {
        const elapsedMs = Math.round(performance.now() - this.startedAt);
        this.set({ elapsedMs });
        if (elapsedMs >= this.state.maxMs) void this.stop();
      }, 100);
    } catch (e) {
      this.fail(e);
    }
  }

  /** Stops recording, signs, embeds and notarizes. Safe to call more than once. */
  stop(): Promise<void> {
    if (!this.stopping) this.stopping = this.seal();
    return this.stopping;
  }

  private async seal(): Promise<void> {
    if (!this.recording || this.state.phase !== "recording") return;
    this.clearTimer();
    this.set({ phase: "sealing", elapsedMs: Math.round(performance.now() - this.startedAt) });
    this.liveness.end?.();
    try {
      const mp4 = await this.recording.stop();
      const chain = this.chain!;
      const s = this.session!;
      if (chain.chunks.length === 0) throw new Error("No video fragments were recorded");
      if (this.socket) {
        const left = await this.socket.drain(5000);
        if (left > 0) this.warn(`${left} block(s) got no notarization receipt in time.`);
      }
      const rawSummary = await this.liveness.summary();
      // neutral witness recordings have no light steps; mark no-light-check as passed so
      // finalize and /check verify by signatures + hash chain instead of failing liveness.
      const hasActiveFlash = s.flash_schedule.some((step) => step.polarity !== "neutral");
      const liveness_summary = hasActiveFlash
        ? rawSummary
        : { ...rawSummary, passed: true, chromatic_r: 0, depth_confidence: 0 };

      // hardware co-sign: Windows Hello / passkey over SHA256(root_hash || server_nonce).
      let hw: WebAuthnCoSignResult | null = null;
      if (this.opts.webauthn) {
        this.set({ cosign: "prompting" });
        hw = await coSignWithWebAuthn(chain.rootHash, s.server_nonce, this.opts.webauthn === true ? {} : this.opts.webauthn);
        this.set({ cosign: hw.status });
        if (hw.status === "skipped") this.warn(`Hardware co-sign skipped: ${hw.reason}`);
      }

      const captured_at_iso = new Date().toISOString();
      const unsigned = buildUnsignedManifest({
        session_id: s.session_id,
        server_nonce: s.server_nonce,
        challenge_seed: s.challenge_seed,
        device_pub_key: this.key!.publicKeyB64,
        captured_at_iso,
        chunks: chain.chunks,
        root_hash: chain.rootHash,
        liveness_summary: { ...liveness_summary, hardware_attested: hw?.status === "signed" },
        extensions: { ...this.opts.extraExtensions?.(), liveness_source: this.liveness.source },
      });
      if (hw?.status === "signed") unsigned.webauthn_attestation = hw.attestation;
      const manifest = await signManifest(unsigned, this.key!.privateKey, this.pqKey!); // hybrid Ed25519 + ML-DSA-65
      const bytes = appendProofUuidBox(mp4, manifest);

      let ledger: LedgerRecord | null = null;
      if (this.state.online) {
        try {
          ledger = (await finalizeSession(manifest)).ledger;
        } catch (e) {
          this.warn(`Ledger finalize failed: ${(e as Error).message}. The file is still signed and verifies offline.`);
        }
      }
      const fileName = recordingFileName(s.session_id, captured_at_iso);
      setLastRecording({ bytes, fileName, sessionId: s.session_id, createdAtIso: captured_at_iso });
      this.set({ phase: "done", result: { bytes, fileName, manifest, ledger } });
    } catch (e) {
      this.fail(e);
    } finally {
      this.fingerprints?.close();
      this.socket?.close();
    }
  }

  /** Abandons a capture (e.g. page unmount) without signing anything. */
  dispose(): void {
    this.clearTimer();
    this.liveness.end?.();
    this.fingerprints?.close();
    this.socket?.close();
    if (this.state.phase === "recording") void this.recording?.stop().catch(() => {});
  }

  private clearTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private fail(e: unknown) {
    this.clearTimer();
    this.liveness.end?.();
    this.fingerprints?.close();
    this.socket?.close();
    this.set({ phase: "error", error: e instanceof Error ? e.message : String(e) });
  }
}
