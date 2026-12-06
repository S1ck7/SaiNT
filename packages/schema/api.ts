// REST + WebSocket payloads. Frozen by T01. Routes are in constants.ts API_ROUTES.
import type { ChunkLiveness, ChunkProof, CaptureMode, FlashStep, LivenessSummary, ProofManifest, SessionPurpose } from "./manifest";

/** Every non-2xx JSON response. */
export interface ApiError {
  error: string;
}

// POST /api/session/init
export interface SessionInitRequest {
  purpose: SessionPurpose;
  capture_mode: CaptureMode;
  device_pub_key: string; // base64 raw Ed25519
  pq_pub_key?: string; // base64 ML-DSA-65 (D-015)
}
export interface SessionInitResponse {
  session_id: string;
  server_nonce: string;
  challenge_seed: string;
  h0: string; // server-computed H_0 so the client can sanity-check its own
  flash_schedule: FlashStep[]; // derived from challenge_seed, covers >= 60s (witness) or GATE_CAPTURE_MS (gate)
}

// WS /ws/notarize/:sessionId  (JSON text frames)
export interface WsChunkMessage {
  type: "chunk";
  chunk: ChunkProof;
}
export type WsClientMessage = WsChunkMessage;

export interface WsReceipt {
  type: "receipt";
  index: number;
  chain_hash: string;
  received_at_iso: string;
}
export interface WsError {
  type: "error";
  index: number | null;
  reason: string; // e.g. "prev_hash does not match last notarized chain_hash"
}
export type WsServerMessage = WsReceipt | WsError;

// POST /api/session/finalize
export interface FinalizeRequest {
  manifest: ProofManifest;
}
export interface LedgerRecord {
  ledger_index: number;
  session_id: string;
  root_hash: string;
  prev_ledger_hash: string; // "0"*64 for the first entry
  ledger_hash: string; // SHA256(utf8(prev_ledger_hash) || utf8(root_hash) || utf8(session_id) || utf8(created_at_iso))
  hardware_attested: boolean;
  created_at_iso: string;
  /** optional public anchor of root_hash; absent when anchoring is off or pending. Never shown on product pages. */
  anchor?: { chain_id: number; contract: string; tx_hash: string; anchored_at_iso: string };
}
export interface FinalizeResponse {
  ok: true;
  ledger: LedgerRecord;
}

// GET /api/proof/:sessionId   (404 + ApiError if unknown)
export interface ProofResponse {
  ledger: LedgerRecord;
  manifest: ProofManifest;
  live_chunks_notarized: number; // chunks received over WS during capture
  live_chain_matches_manifest: boolean;
}

// POST /api/tamper/:attack
// Request body: raw .mp4 bytes (Content-Type: application/octet-stream).
// Response: attacked .mp4 bytes (Content-Type: video/mp4), or ApiError JSON.
// Header X-Tamper-Affected-Chunks: comma-separated chunk indexes the attack touched, e.g. "2".

// POST /api/captcha/verify  (gate mode: video never leaves the browser)
export interface CaptchaVerifyRequest {
  session_id: string;
  liveness: ChunkLiveness; // measured over the whole GATE_CAPTURE_MS window
  summary: LivenessSummary;
  signature: string; // Ed25519 by device key over utf8(canonicalJSON({session_id, liveness, summary}))
  pq_signature?: string; // ML-DSA-65 over the same bytes (D-015); required if the session has pq_pub_key
}
export type CaptchaVerifyResponse =
  | { ok: true; token: string; expires_at_iso: string; claims: GateTokenClaims }
  | { ok: false; reason: string };

/** JWT (HS256) payload. Secret from .env GATE_JWT_SECRET, dev default allowed. */
export interface GateTokenClaims {
  sub: string; // session_id
  human: true;
  r: number; // chromatic correlation
  iat: number;
  exp: number;
}

// POST /api/lookup-soft  (stretch T15)
export interface SoftLookupRequest {
  face_dhashes: string[];
  frame_dhashes: string[];
  audio_fingerprints: string[];
}
export interface SoftLookupResponse {
  match: null | { session_id: string; video_match: number; audio_match: number; offset_s: number; ledger: LedgerRecord };
}
