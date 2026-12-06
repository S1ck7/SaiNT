/*
 * Rolling hash chain (frozen in packages/schema/manifest.ts header):
 *   H_0 = SHA256(utf8(session_id) || utf8(server_nonce) || utf8(device_pub_key))
 *   T_n = SHA256(utf8(canonicalJSON(telemetryOf(chunk_n))))
 *   H_n = SHA256(fragment_bytes_n || utf8(H_{n-1}) || utf8(T_n) || utf8(String(start_ms_n)))
 *   root_hash = H_last
 *
 * Capture:  const chain = await HashChain.start(session_id, server_nonce, key.publicKeyB64);
 *                 const proof = await chain.append({ start_ms, end_ms, fragmentBytes, liveness });
 *                 ... chain.chunks, chain.rootHash -> UnsignedManifest -> signManifest -> appendProofUuidBox
 * Verify:   const result = await verifyMp4Buffer(fileBytes, { ledgerMatch });
 */
import {
  LIVENESS_THRESHOLDS,
  type ChunkProof,
  type ChunkVerification,
  type ProofManifest,
  type TrustTier,
  type VerificationResult,
} from "@hp/schema";
import { scoreManifestLiveness } from "@hp/liveness/scoring";
import { concatBytes, sha256Hex, utf8 } from "../bytes";
import { canonicalJSON } from "../canonicalJSON";
import { verifyManifestSignatures } from "../crypto/ed25519";
import { extractFragments, walkTopLevelBoxes } from "../mp4/boxWalker";
import { readProofUuidBox } from "../mp4/uuidBox";

export type ChunkTelemetry = Pick<ChunkProof, "liveness" | "sensor_fusion" | "face_dhashes" | "frame_dhashes" | "audio_fingerprints" | "extensions">;

export function telemetryOf(chunk: ChunkTelemetry): ChunkTelemetry {
  return {
    liveness: chunk.liveness,
    sensor_fusion: chunk.sensor_fusion,
    face_dhashes: chunk.face_dhashes,
    frame_dhashes: chunk.frame_dhashes,
    audio_fingerprints: chunk.audio_fingerprints,
    extensions: chunk.extensions,
  };
}

export function computeH0(session_id: string, server_nonce: string, device_pub_key: string): Promise<string> {
  return sha256Hex(concatBytes(utf8(session_id), utf8(server_nonce), utf8(device_pub_key)));
}

export function computeTelemetryHash(chunk: ChunkTelemetry): Promise<string> {
  return sha256Hex(utf8(canonicalJSON(telemetryOf(chunk))));
}

export function computeChainHash(fragmentBytes: Uint8Array, prevHash: string, telemetryHash: string, startMs: number): Promise<string> {
  return sha256Hex(concatBytes(fragmentBytes, utf8(prevHash), utf8(telemetryHash), utf8(String(startMs))));
}

export interface ChunkInput extends ChunkTelemetry {
  start_ms: number;
  end_ms: number;
  fragmentBytes: Uint8Array; // exact moof+mdat bytes as written into the file
}

export async function buildChunkProof(index: number, input: ChunkInput, prevHash: string): Promise<ChunkProof> {
  const { fragmentBytes, start_ms, end_ms, ...rest } = input;
  const telemetry = telemetryOf(rest);
  const telemetry_hash = await computeTelemetryHash(telemetry);
  const proof: ChunkProof = {
    index,
    start_ms,
    end_ms,
    fragment_sha256: await sha256Hex(fragmentBytes),
    prev_hash: prevHash,
    telemetry_hash,
    chain_hash: await computeChainHash(fragmentBytes, prevHash, telemetry_hash, start_ms),
    liveness: telemetry.liveness,
  };
  // Keep optional fields absent (not `undefined`) so the object equals its JSON round-trip.
  for (const k of ["sensor_fusion", "face_dhashes", "frame_dhashes", "audio_fingerprints", "extensions"] as const) {
    if (telemetry[k] !== undefined) (proof as unknown as Record<string, unknown>)[k] = telemetry[k];
  }
  return proof;
}

/** Stateful chain builder for capture. Appends must be awaited in order. */
export class HashChain {
  readonly chunks: ChunkProof[] = [];
  private constructor(readonly h0: string) {}

  static async start(session_id: string, server_nonce: string, device_pub_key: string): Promise<HashChain> {
    return new HashChain(await computeH0(session_id, server_nonce, device_pub_key));
  }

  /** H_{n-1} for the next chunk (H_0 before the first). */
  get head(): string {
    return this.chunks.length ? this.chunks[this.chunks.length - 1]!.chain_hash : this.h0;
  }

  get rootHash(): string {
    return this.head;
  }

  async append(input: ChunkInput): Promise<ChunkProof> {
    const proof = await buildChunkProof(this.chunks.length, input, this.head);
    this.chunks.push(proof);
    return proof;
  }
}

// ---------------------------------------------------------------- verification

export interface ChunkReplayResult {
  chunks: ChunkVerification[];
  chain_valid: boolean;
  reasons: string[];
}

/**
 * Replays the chain against the fragments actually present in the file.
 * Each chunk is checked with its own manifest prev_hash, so an edit turns only the blocks it
 * touched red. Fragments are aligned by content hash (in order), so a removed fragment shows as
 * "missing" instead of shifting every later block.
 */
export async function replayChain(fragments: Uint8Array[], manifest: ProofManifest): Promise<ChunkReplayResult> {
  const reasons: string[] = [];
  const expected = manifest.chunks;
  const fragShas = await Promise.all(fragments.map((f) => sha256Hex(f)));
  const h0 = await computeH0(manifest.session_id, manifest.server_nonce, manifest.device_pub_key);

  // Pass 1: in-order exact matches by fragment SHA-256.
  const fileIdxOf: (number | null)[] = expected.map(() => null);
  const claimed = new Set<number>();
  let cursor = 0;
  expected.forEach((c, n) => {
    for (let i = cursor; i < fragShas.length; i++) {
      if (!claimed.has(i) && fragShas[i] === c.fragment_sha256) {
        fileIdxOf[n] = i;
        claimed.add(i);
        cursor = i + 1;
        return;
      }
    }
  });
  // Pass 2: an unmatched chunk takes the first unclaimed fragment between its matched neighbours
  // (that fragment was edited); with none there, the chunk is missing.
  expected.forEach((_, n) => {
    if (fileIdxOf[n] !== null) return;
    let lo = -1;
    for (let k = n - 1; k >= 0; k--) if (fileIdxOf[k] !== null) { lo = fileIdxOf[k]!; break; }
    let hi = fragShas.length;
    for (let k = n + 1; k < expected.length; k++) if (fileIdxOf[k] !== null) { hi = fileIdxOf[k]!; break; }
    for (let i = lo + 1; i < hi; i++) {
      if (!claimed.has(i)) {
        fileIdxOf[n] = i;
        claimed.add(i);
        break;
      }
    }
  });

  const chunks: ChunkVerification[] = [];
  for (let n = 0; n < expected.length; n++) {
    const c = expected[n]!;
    const fi = fileIdxOf[n] ?? null;
    const base = { index: n, start_ms: c.start_ms, end_ms: c.end_ms, expected_hash: c.chain_hash ?? null };
    if (fi === null) {
      chunks.push({ ...base, status: "missing", actual_hash: null });
      reasons.push(`Block #${n + 1}: fragment missing from file`);
      continue;
    }
    const telemetryHash = await computeTelemetryHash(c);
    const actual = await computeChainHash(fragments[fi]!, c.prev_hash, telemetryHash, c.start_ms);
    const problems: string[] = [];
    if (fragShas[fi] !== c.fragment_sha256) problems.push("video/audio bytes changed");
    if (telemetryHash !== c.telemetry_hash) problems.push("telemetry changed");
    if (actual !== c.chain_hash) problems.push("chain hash mismatch");
    if (c.index !== n) problems.push("index out of order");
    if (c.prev_hash !== (n === 0 ? h0 : expected[n - 1]!.chain_hash)) problems.push("link to previous block broken");
    chunks.push({ ...base, status: problems.length ? "tampered" : "valid", actual_hash: actual });
    if (problems.length) reasons.push(`Block #${n + 1}: ${problems.join(", ")}`);
  }

  // Fragments in the file that the manifest never notarized (inserted content).
  let extraStart = expected.length ? expected[expected.length - 1]!.end_ms : 0;
  for (let i = 0; i < fragments.length; i++) {
    if (claimed.has(i)) continue;
    chunks.push({
      index: chunks.length,
      start_ms: extraStart,
      end_ms: extraStart,
      status: "tampered",
      expected_hash: null,
      actual_hash: fragShas[i]!,
    });
    reasons.push(`File fragment ${i + 1} is not in the signed manifest (inserted content)`);
  }

  const last = expected[expected.length - 1];
  const rootOk = last ? manifest.root_hash === last.chain_hash : manifest.root_hash === h0;
  if (!rootOk) reasons.push("root_hash does not match the last block");
  if (expected.length === 0) reasons.push("manifest has no blocks");
  const chain_valid = expected.length > 0 && rootOk && chunks.every((c) => c.status === "valid");
  return { chunks, chain_valid, reasons };
}

export interface VerifyOptions {
  /** Result of GET /api/proof/:id root_hash comparison. Omit when offline: not checked, not held against the file. */
  ledgerMatch?: boolean;
  /** Result of a WebAuthn check. Without it, hardware attestation is reported as false. */
  hardwareAttested?: boolean;
}

function evaluateManifestLiveness(m: ProofManifest): { passed: boolean; recomputedR: number } {
  const s = m.liveness_summary;
  if (!s || s.passed !== true || typeof s.chromatic_r !== "number") {
    return { passed: false, recomputedR: 0 };
  }
  // neutral witness recording (no light steps) — no light check; verified by signatures + hash chain.
  const hasActiveFlash = m.chunks.some((c) => c.liveness.flash_states.some((p) => p !== "neutral"));
  if (m.chunks.length > 0 && !hasActiveFlash) {
    return { passed: true, recomputedR: 0 };
  }
  const scored = scoreManifestLiveness(m.chunks, s.preset);
  const floor = LIVENESS_THRESHOLDS[s.preset] ?? 0;
  const threshold = Math.max(floor, typeof s.threshold === "number" ? s.threshold : floor);
  const passed = scored.passed && scored.r >= threshold;
  return { passed, recomputedR: scored.r };
}

/** Full offline verification of an .mp4: proof box, signature, chain replay, liveness -> trust tier. */
export async function verifyMp4Buffer(mp4: Uint8Array, opts: VerifyOptions = {}): Promise<VerificationResult> {
  const walk = walkTopLevelBoxes(mp4);
  const proof = readProofUuidBox(mp4);
  const reasons: string[] = [];
  if (walk.error) reasons.push(`MP4 structure: ${walk.error}`);

  const empty = {
    manifest: null,
    signature_valid: false,
    chain_valid: false,
    ledger_match: false,
    liveness_passed: false,
    hardware_attested: false,
    quantum_safe: false,
    chunks: [] as ChunkVerification[],
  };
  if (proof.status === "absent") {
    return { ...empty, tier: "unverified", reasons: [...reasons, "No humanity proof embedded in this file"] };
  }
  if (proof.status === "malformed") {
    return { ...empty, tier: "tampered", reasons: [...reasons, proof.error] };
  }

  const manifest = proof.manifest;
  const sigs = await verifyManifestSignatures(manifest);
  const signature_valid = sigs.valid;
  if (!sigs.classical) reasons.push("Signature invalid: the manifest was edited or signed by another key");
  if (sigs.pq === false) reasons.push("Post-quantum signature (ML-DSA-65) missing or invalid although the manifest declares a pq_pub_key");
  if (sigs.pq === null) reasons.push("Classical signature only (no post-quantum key): not quantum-safe");

  let replay: ChunkReplayResult;
  try {
    replay = await replayChain(extractFragments(mp4, walk.boxes).map((f) => f.bytes), manifest);
  } catch (e) {
    replay = { chunks: [], chain_valid: false, reasons: [`Chain replay failed: ${(e as Error).message}`] };
  }
  reasons.push(...replay.reasons);

  const ledger_match = opts.ledgerMatch === true;
  if (opts.ledgerMatch === false) reasons.push("Ledger record does not match this file's root hash");
  if (opts.ledgerMatch === undefined) reasons.push("Ledger not checked (offline)");

  const livenessEval = evaluateManifestLiveness(manifest);
  const liveness_passed = livenessEval.passed;
  if (!liveness_passed) {
    reasons.push(
      `Liveness check failed: recomputed 3D chromatic correlation (${livenessEval.recomputedR.toFixed(3)}) did not pass threshold`,
    );
  }

  const hardware_attested = opts.hardwareAttested === true;

  let tier: TrustTier;
  if (!signature_valid || !replay.chain_valid || opts.ledgerMatch === false) tier = "tampered";
  else if (!liveness_passed) tier = "failed_liveness";
  else tier = "verified_human_original";

  return {
    tier,
    manifest,
    signature_valid,
    chain_valid: replay.chain_valid,
    ledger_match,
    liveness_passed,
    hardware_attested,
    quantum_safe: sigs.quantum_safe,
    chunks: replay.chunks,
    reasons,
  };
}
