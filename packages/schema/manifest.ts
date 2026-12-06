/*
 * Proof manifest + verification types. Frozen by T01.
 *
 * ENCODING RULES (browser and Node must match byte-for-byte):
 * - All hashes: SHA-256, lowercase hex. Keys and signatures: base64 (standard, with padding).
 * - canonicalJSON(x): JSON with object keys sorted recursively, no whitespace, `undefined` fields omitted.
 * - utf8(s): UTF-8 bytes of string s.  `||` = byte concatenation.
 *
 * HASH CHAIN (approach1 1.4 B):
 *   H_0 = SHA256(utf8(session_id) || utf8(server_nonce) || utf8(device_pub_key))
 *   T_n = SHA256(utf8(canonicalJSON(telemetryOf(chunk_n))))
 *         telemetryOf = { liveness, sensor_fusion?, face_dhashes?, frame_dhashes?, audio_fingerprints?, extensions? }
 *   H_n = SHA256(fragment_bytes_n || utf8(H_{n-1}) || utf8(T_n) || utf8(String(start_ms_n)))
 *   fragment_bytes_n = exact bytes of the n-th (moof + mdat) pair in the file.
 *   root_hash = H_last.
 *
 * SIGNATURE (hybrid, D-015): both signatures cover the SAME bytes
 *   M = utf8(canonicalJSON(manifest without `signature` and without `pq_signature`))
 *   signature    = Ed25519(M)          with device_pub_key
 *   pq_signature = ML-DSA-65(M)        with pq_pub_key (FIPS 204, @noble/post-quantum)
 * A manifest that has pq_pub_key must have a valid pq_signature; both must verify.
 * LIVENESS: chromatic_correlation / passed written by the client are display-only.
 *   Server and verifier recompute r from flash_states + left/right_cheek_rb_delta with the
 *   shared pure scorer in @hp/liveness, against the schedule derived from challenge_seed.
 * MP4: manifest is stored as utf8(canonicalJSON(manifest)) in a `uuid` box appended at EOF (approach1 1.4 A).
 */
import type { LivenessPreset, PROTOCOL_VERSION } from "./constants";

export type FlashPolarity = "neutral" | "left_red_right_cyan" | "left_cyan_right_red";
export type CaptureMode = "web_desktop" | "web_mobile";
export type SessionPurpose = "witness" | "gate";

export interface FlashStep {
  polarity: FlashPolarity;
  start_ms: number; // from recording start
  duration_ms: number;
}

/** Liveness measured during one chunk (or one gate window). */
export interface ChunkLiveness {
  flash_states: FlashPolarity[]; // one per flash step inside the chunk
  left_cheek_rb_delta: number[]; // normalized (R-B)/(R+B+1), one per flash step
  right_cheek_rb_delta: number[];
  chromatic_correlation: number; // -1..1, lag-adjusted Pearson r vs expected wave
  face_detected: boolean;
}

export interface ChunkProof {
  index: number; // 0, 1, 2...
  start_ms: number;
  end_ms: number;
  fragment_sha256: string; // SHA256(fragment_bytes)
  prev_hash: string; // H_{n-1} (H_0 for index 0)
  telemetry_hash: string; // T_n
  chain_hash: string; // H_n
  liveness: ChunkLiveness;
  sensor_fusion?: { imu_samples: number; gyro_variance: number; parallax_correlation: number };
  face_dhashes?: string[]; // stretch T15
  frame_dhashes?: string[]; // stretch T15
  audio_fingerprints?: string[]; // stretch T15
  extensions?: Record<string, unknown>;
}

export interface WebAuthnAttestation {
  // stretch T14: hardware signature over SHA256(utf8(root_hash) || utf8(server_nonce))
  credential_id: string;
  authenticator_data: string;
  client_data_json: string;
  signature: string;
  public_key?: string; // COSE or SPKI base64, so the verifier can check it offline
}

export interface LivenessSummary {
  passed: boolean;
  preset: LivenessPreset;
  threshold: number;
  chromatic_r: number; // overall correlation across the session
  depth_confidence: number; // 0..1, for display
  sensor_fusion_present: boolean;
  hardware_attested: boolean;
}

export interface ProofManifest {
  protocol_version: typeof PROTOCOL_VERSION;
  session_id: string;
  server_nonce: string;
  challenge_seed: string;
  captured_at_iso: string;
  capture_mode: CaptureMode;
  device_pub_key: string; // base64 raw 32-byte Ed25519 public key
  pq_pub_key?: string; // base64 ML-DSA-65 public key (D-015)
  webauthn_attestation?: WebAuthnAttestation;
  chunks: ChunkProof[];
  root_hash: string;
  liveness_summary: LivenessSummary;
  extensions?: Record<string, unknown>;
  signature: string; // see SIGNATURE above
  pq_signature?: string; // base64 ML-DSA-65 signature, see SIGNATURE above
}

export type UnsignedManifest = Omit<ProofManifest, "signature" | "pq_signature">;

// ---------- Verification (output of packages/core verifyMp4Buffer + verifier UI) ----------

export type ChunkStatus = "valid" | "tampered" | "missing";

export interface ChunkVerification {
  index: number;
  start_ms: number;
  end_ms: number;
  status: ChunkStatus;
  expected_hash: string | null; // chain_hash from manifest (null if chunk not in manifest)
  actual_hash: string | null; // recomputed (null if fragment missing from file)
}

/** The 4 trust tiers (approach1 1.5 M5.1) plus "unverified" when no proof and no match. */
export type TrustTier =
  | "verified_human_original" // emerald
  | "matched_source_reencoded" // amber, stretch T15
  | "tampered" // crimson
  | "failed_liveness" // slate/red
  | "unverified"; // no uuid box, no ledger match

export interface VerificationResult {
  tier: TrustTier;
  manifest: ProofManifest | null;
  signature_valid: boolean;
  chain_valid: boolean; // every chunk valid and root_hash matches
  ledger_match: boolean;
  liveness_passed: boolean;
  hardware_attested: boolean;
  quantum_safe?: boolean; // ML-DSA-65 signature present and valid (D-015)
  chunks: ChunkVerification[];
  reasons: string[]; // human-readable, shown in the UI
}
