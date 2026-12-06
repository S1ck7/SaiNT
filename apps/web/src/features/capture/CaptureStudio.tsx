import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  IDLE_PANEL_COLOR,
  preloadFaceLandmarker,
  settleAndLockCamera,
  stopCameraTracks,
  type PhotometricScoreDetail,
} from "@hp/liveness";
import { LIVENESS_THRESHOLDS, type LivenessPreset } from "@hp/schema";
import { BlockCard, HudButton, HudPanel, formatTimestamp, truncateHash, type BlockCardStatus } from "../../components";
import { LivenessChart } from "../verifier/LivenessChart";
import {
  CaptureController,
  initialCaptureState,
  type CaptureBlock,
  type CaptureOptions,
  type CaptureState,
} from "./captureController";
import { LiveLivenessSession, type LiveLivenessStats } from "./liveLiveness";
import { isWebAuthnAvailable } from "./webauthn";

const NOTARIZE_TO_CARD: Record<CaptureBlock["notarize"], BlockCardStatus> = {
  sent: "pending",
  notarized: "valid",
  rejected: "tampered",
  offline: "valid",
};

const PRESETS: { value: LivenessPreset; label: string }[] = [
  { value: "indoor", label: "Indoor" },
  { value: "dim", label: "Dim room" },
  { value: "stage_bright", label: "Stage / bright" },
];

function Field({ label, value, tone }: { label: string; value: string; tone?: "ok" | "bad" }) {
  const color = tone === "ok" ? "text-emerald-300" : tone === "bad" ? "text-rose-300" : "text-slate-200";
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-slate-800/70 py-1.5 last:border-0">
      <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-slate-500">{label}</span>
      <span className={`truncate text-right font-mono text-xs ${color}`} title={value}>
        {value}
      </span>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "ok" | "bad" | "wait" }) {
  const color = tone === "ok" ? "text-emerald-300" : tone === "bad" ? "text-rose-300" : tone === "wait" ? "text-amber-300" : "text-slate-200";
  return (
    <div className="rounded border border-slate-800 bg-slate-900/70 px-2 py-1.5 font-mono">
      <div className="text-[9px] uppercase tracking-wider text-slate-500">{label}</div>
      <div className={`text-sm font-bold tabular-nums ${color}`}>{value}</div>
    </div>
  );
}

export function CaptureStudio(props: { options?: CaptureOptions }) {
  const navigate = useNavigate();
  const [state, setState] = useState<CaptureState>(() => initialCaptureState(props.options?.maxMs));
  const [stats, setStats] = useState<LiveLivenessStats | null>(null);
  const [trackerStatus, setTrackerStatus] = useState<string | null>(null);
  const [detail, setDetail] = useState<PhotometricScoreDetail | null>(null);
  const [preset, setPreset] = useState<LivenessPreset>("indoor");
  const [hwAvailable, setHwAvailable] = useState(false);
  const [hwEnabled, setHwEnabled] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const controllerRef = useRef<CaptureController | null>(null);
  const livenessRef = useRef<LiveLivenessSession | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const leftRef = useRef<HTMLDivElement | null>(null);
  const rightRef = useRef<HTMLDivElement | null>(null);

  const stopCamera = () => {
    if (streamRef.current) void stopCameraTracks(streamRef.current); // T59: exposure back to automatic first
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  };

  useEffect(
    () => () => {
      controllerRef.current?.dispose();
      stopCamera();
    },
    [],
  );

  // load MediaPipe from localhost as soon as the page opens, so Start works even if the
  // network (incl. DevTools offline) drops afterwards. Shared and cached per page.
  useEffect(() => {
    let live = true;
    preloadFaceLandmarker(undefined, (m) => live && setTrackerStatus(m)).then(
      ({ delegate }) => live && setTrackerStatus(`Face tracker ready (${delegate})`),
      (e: unknown) => live && setTrackerStatus(`Face tracker unavailable: ${e instanceof Error ? e.message : String(e)}`),
    );
    void isWebAuthnAvailable().then((ok) => {
      if (!live) return;
      setHwAvailable(ok);
      setHwEnabled(ok); // on by default when Windows Hello / a platform passkey exists
    });
    return () => {
      live = false;
    };
  }, []);

  // Release the camera once the capture is sealed or failed; keep the scorer diagnostics.
  useEffect(() => {
    if (state.phase === "done" || state.phase === "error") {
      stopCamera();
      setDetail(livenessRef.current?.detail ?? null);
    }
  }, [state.phase]);

  const downloadUrl = useMemo(() => {
    if (!state.result) return null;
    return URL.createObjectURL(new Blob([state.result.bytes as Uint8Array<ArrayBuffer>], { type: "video/mp4" }));
  }, [state.result]);
  useEffect(() => () => void (downloadUrl && URL.revokeObjectURL(downloadUrl)), [downloadUrl]);

  async function openCamera(): Promise<MediaStream | null> {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
        audio: { echoCancellation: false, noiseSuppression: false },
      });
    } catch {
      try {
        return await navigator.mediaDevices.getUserMedia({ video: true });
      } catch (e) {
        setCameraError(`Camera unavailable: ${(e as Error).message}`);
        return null;
      }
    }
  }

  async function start() {
    setCameraError(null);
    setStats(null);
    setDetail(null);
    const stream = await openCamera();
    const video = videoRef.current;
    if (!stream || !video) return;
    streamRef.current = stream;
    video.srcObject = stream;
    await video.play().catch(() => {});
    const track = stream.getVideoTracks()[0];
    if (track) {
      // back to automatic, let exposure settle on the scene, then the AE/AWB lock with the darkening guard.
      const lock = await settleAndLockCamera(track, video);
      console.debug("[capture] camera lock", lock, track.getSettings?.());
    }

    const liveness = new LiveLivenessSession({
      video,
      leftPanel: leftRef.current,
      rightPanel: rightRef.current,
      overlay: overlayRef.current,
      preset,
      onStats: setStats,
      onStatus: setTrackerStatus,
    });
    livenessRef.current = liveness;
    void liveness.prepare(); // MediaPipe loads while the session is initialised

    const controller = new CaptureController(setState, { webauthn: hwEnabled, ...props.options, liveness });
    controllerRef.current = controller;
    await controller.start(stream);
    if (liveness.error) setTrackerStatus(liveness.error);
  }

  function reset() {
    controllerRef.current?.dispose();
    controllerRef.current = null;
    livenessRef.current = null;
    stopCamera();
    setStats(null);
    setDetail(null);
    setState(initialCaptureState(props.options?.maxMs));
  }

  const { phase, blocks, result } = state;
  const recording = phase === "recording";
  const capturing = phase === "starting" || recording || phase === "sealing";
  const progress = Math.min(1, state.elapsedMs / state.maxMs);
  const notarizedCount = blocks.filter((b) => b.notarize === "notarized").length;
  const threshold = LIVENESS_THRESHOLDS[preset];
  const trackerFailed = trackerStatus?.startsWith("Face tracker unavailable") ?? false;

  return (
    <div className="flex flex-col gap-6">
      {/* Stage: flash panel | camera + HUD | flash panel. Fullscreen while capturing so the panels light the face. */}
      <div
        className={
          capturing
            ? "fixed inset-0 z-50 grid grid-cols-[1fr_minmax(300px,400px)_1fr] bg-black"
            : "grid grid-cols-[40px_minmax(0,1fr)_40px] overflow-hidden rounded-lg border border-slate-800"
        }
      >
        <div ref={leftRef} style={{ backgroundColor: IDLE_PANEL_COLOR }} />
        <div className="flex max-h-screen flex-col gap-3 overflow-y-auto bg-slate-950 p-4">
          <div className="flex items-center justify-between font-mono">
            <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-cyan-300">Capture Studio // 01</span>
            <span className="text-sm tabular-nums text-slate-300">
              {recording && <span className="mr-2 inline-block h-2 w-2 animate-pulse rounded-full bg-rose-500" />}
              {formatTimestamp(state.elapsedMs)} / {formatTimestamp(state.maxMs)}
            </span>
          </div>

          <div className="relative aspect-video overflow-hidden rounded-md border border-slate-800 bg-black">
            <video ref={videoRef} muted playsInline className="h-full w-full -scale-x-100 object-cover" />
            <canvas ref={overlayRef} className="pointer-events-none absolute inset-0 h-full w-full" />
            {phase === "idle" && (
              <div className="absolute inset-0 flex items-center justify-center font-mono text-xs uppercase tracking-[0.2em] text-slate-500">
                Camera off — press start
              </div>
            )}
            {phase === "done" && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-950/85 font-mono text-emerald-300">
                <span className="text-lg tracking-[0.2em]">PROOF SEALED</span>
                <span className="text-xs text-slate-400">{blocks.length} blocks · camera released</span>
              </div>
            )}
          </div>

          <div className="h-1.5 overflow-hidden rounded bg-slate-800">
            <div className="h-full bg-rose-500 transition-[width] duration-100" style={{ width: `${progress * 100}%` }} />
          </div>

          {capturing && (
            <div className="grid grid-cols-3 gap-2">
              <Stat label="Face" value={stats?.faceLock ? "LOCK" : "—"} tone={stats?.faceLock ? "ok" : "wait"} />
              <Stat
                label={`r (≥${threshold.toFixed(2)})`}
                value={stats?.r == null ? "…" : stats.r.toFixed(2)}
                tone={stats?.passing == null ? "wait" : stats.passing ? "ok" : "bad"}
              />
              <Stat label="Blocks" value={`${blocks.length}`} />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            {(phase === "idle" || phase === "starting") && (
              <HudButton variant="danger" loading={phase === "starting"} onClick={() => void start()}>
                ● Start capture
              </HudButton>
            )}
            {(recording || phase === "sealing") && (
              <HudButton variant="ghost" loading={phase === "sealing"} onClick={() => void controllerRef.current?.stop()}>
                {phase === "sealing" ? "Signing" : "■ Stop & sign"}
              </HudButton>
            )}
            {(phase === "done" || phase === "error") && (
              <HudButton variant="ghost" onClick={reset}>
                New capture
              </HudButton>
            )}
            {phase === "idle" && (
              <label className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-slate-400">
                Light
                <select
                  value={preset}
                  onChange={(e) => setPreset(e.target.value as LivenessPreset)}
                  className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-200"
                >
                  {PRESETS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {phase === "idle" && (
              <label
                className={`flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider ${hwAvailable ? "text-slate-400" : "text-slate-600"}`}
                title={hwAvailable ? "Co-sign the root hash with Windows Hello / passkey on stop" : "No platform authenticator detected"}
              >
                <input type="checkbox" checked={hwEnabled} disabled={!hwAvailable} onChange={(e) => setHwEnabled(e.target.checked)} />
                Hardware co-sign
              </label>
            )}
          </div>
          {state.cosign === "prompting" && (
            <p className="font-mono text-xs text-cyan-300">Confirm with Windows Hello / passkey to co-sign the root hash…</p>
          )}

          {(phase === "idle" || phase === "starting") && (
            <p className="font-mono text-[11px] leading-relaxed text-slate-500">
              Face the screen at arm's length, screen brightness ≥ 70%. The side panels flash red/cyan: a real 3D face reflects
              them differently on each cheek.
            </p>
          )}
          {trackerStatus && (
            <p className={`font-mono text-[11px] ${trackerFailed ? "text-rose-300" : "text-slate-500"}`}>{trackerStatus}</p>
          )}
          {(cameraError || state.error) && <p className="font-mono text-xs text-rose-300">ERROR // {cameraError ?? state.error}</p>}
          {state.warnings.map((w) => (
            <p key={w} className="font-mono text-xs text-amber-300">
              WARN // {w}
            </p>
          ))}

          {capturing && blocks.length > 0 && (
            <div className="flex flex-col gap-1.5">
              {blocks.map((b) => (
                <BlockCard
                  key={b.index}
                  index={b.index}
                  hash={b.chain_hash}
                  status={NOTARIZE_TO_CARD[b.notarize]}
                  startMs={b.start_ms}
                  endMs={b.end_ms}
                  notarized={b.notarize === "notarized"}
                />
              ))}
            </div>
          )}
        </div>
        <div ref={rightRef} style={{ backgroundColor: IDLE_PANEL_COLOR }} />
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="flex flex-col gap-6">
          {result && (
            <HudPanel kicker="Signed artefact" title={result.fileName} tone="emerald">
              <Field label="Root hash" value={result.manifest.root_hash} />
              <Field
                label="Signatures"
                value={result.manifest.pq_signature ? "Ed25519 + ML-DSA-65 (quantum-safe)" : "Ed25519 only"}
                tone={result.manifest.pq_signature ? "ok" : undefined}
              />
              <Field label="Ed25519 sig" value={truncateHash(result.manifest.signature, 10, 10)} />
              <Field label="File size" value={`${(result.bytes.byteLength / 1024).toFixed(1)} KB`} />
              <Field
                label="Ledger"
                value={result.ledger ? `#${result.ledger.ledger_index} · ${truncateHash(result.ledger.ledger_hash)}` : "not notarized (offline)"}
              />
              <Field
                label="Hardware"
                value={
                  result.manifest.webauthn_attestation
                    ? `WebAuthn co-signed · ${truncateHash(result.manifest.webauthn_attestation.credential_id, 6, 4)}`
                    : state.cosign === "skipped"
                      ? "co-sign skipped"
                      : "off"
                }
                tone={result.manifest.webauthn_attestation ? "ok" : undefined}
              />
              <div className="mt-4 flex flex-wrap gap-3">
                {downloadUrl && (
                  <a href={downloadUrl} download={result.fileName}>
                    <HudButton variant="emerald" tabIndex={-1}>
                      ↓ Download .mp4
                    </HudButton>
                  </a>
                )}
                <HudButton
                  variant="primary"
                  onClick={() =>
                    navigate("/dev/verify", {
                      state: { bytes: result.bytes, filename: result.fileName, sourceLabel: "Capture Studio" },
                    })
                  }
                >
                  Send to Verifier →
                </HudButton>
              </div>
            </HudPanel>
          )}

          {result && (
            <HudPanel
              kicker="3D photometric liveness"
              title={result.manifest.liveness_summary.passed ? "Real 3D face response" : "Liveness not proven"}
              tone={result.manifest.liveness_summary.passed ? "emerald" : "crimson"}
            >
              <Field
                label="Chromatic r"
                value={`${result.manifest.liveness_summary.chromatic_r.toFixed(3)} (min ${result.manifest.liveness_summary.threshold.toFixed(2)}, ${result.manifest.liveness_summary.preset})`}
                tone={result.manifest.liveness_summary.passed ? "ok" : "bad"}
              />
              {detail && (
                <>
                  <Field label="L / R cheek r" value={`${detail.rLeft.toFixed(2)} / ${detail.rRight.toFixed(2)}`} />
                  <Field
                    label="Swing ΔD"
                    value={`${detail.deltaD.toFixed(4)}${detail.amplitudeOk ? "" : " (too small)"}`}
                    tone={detail.amplitudeOk ? undefined : "bad"}
                  />
                  <Field label="Camera lag" value={`${detail.bestLagMs} ms`} />
                  <Field label="Face coverage" value={`${Math.round(detail.faceCoverage * 100)}%`} />
                </>
              )}
              <LivenessChart className="mt-4" manifest={result.manifest} />
            </HudPanel>
          )}
        </div>

        <div className="flex flex-col gap-6">
          <HudPanel kicker="Session" title={state.online ? "Ledger link" : "Offline mode"} tone={state.online ? "cyan" : "amber"}>
            <Field label="Session" value={state.sessionId ?? "—"} />
            <Field label="H₀" value={state.h0 ? truncateHash(state.h0, 8, 8) : "—"} />
            <Field label="Device key" value={state.devicePubKey ? truncateHash(state.devicePubKey, 8, 6) : "—"} />
            <Field label="Notarized" value={`${notarizedCount} / ${blocks.length}`} />
          </HudPanel>

          <HudPanel kicker="Hash chain" title="Block ticker" padding="sm">
            <div className="flex flex-col gap-2">
              {blocks.length === 0 && <p className="px-1 py-3 font-mono text-xs text-slate-500">Blocks appear every 2 s while recording.</p>}
              {blocks.map((b) => (
                <div key={b.index} title={b.reason}>
                  <BlockCard
                    index={b.index}
                    hash={b.chain_hash}
                    status={NOTARIZE_TO_CARD[b.notarize]}
                    startMs={b.start_ms}
                    endMs={b.end_ms}
                    notarized={b.notarize === "notarized"}
                  />
                  {b.notarize === "rejected" && <p className="mt-1 px-1 font-mono text-[11px] text-rose-300">{b.reason}</p>}
                </div>
              ))}
            </div>
          </HudPanel>
        </div>
      </div>
    </div>
  );
}
