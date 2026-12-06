import {
  PROTOCOL_VERSION,
  type CaptchaVerifyRequest,
  type ChunkLiveness,
  type ChunkProof,
  type LivenessSummary,
  type ProofManifest,
  type SessionInitRequest,
} from "@hp/schema";
import {
  PQ_PUBLIC_KEY_BYTES,
  PQ_SIGNATURE_BYTES,
  fromBase64,
  toBase64,
} from "@hp/core";

const HASH = /^[a-f0-9]{64}$/;

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBase64(value: unknown, length: number): value is string {
  if (typeof value !== "string" || value.length !== Math.ceil(length / 3) * 4) return false;
  try {
    const bytes = fromBase64(value);
    return bytes.length === length && toBase64(bytes) === value;
  } catch {
    return false;
  }
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value);
}

function isCaptureMode(value: unknown) {
  return value === "web_desktop" || value === "web_mobile";
}

export function isSessionInit(value: unknown): value is SessionInitRequest {
  if (!isObject(value)) return false;
  const hasPq = "pq_pub_key" in value && value.pq_pub_key !== undefined;
  return (
    (value.purpose === "witness" || value.purpose === "gate") &&
    isCaptureMode(value.capture_mode) &&
    isBase64(value.device_pub_key, 32) &&
    (!hasPq || isBase64(value.pq_pub_key, PQ_PUBLIC_KEY_BYTES))
  );
}

function isPolarity(value: unknown) {
  return value === "neutral" || value === "left_red_right_cyan" || value === "left_cyan_right_red";
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function isLiveness(value: unknown): value is ChunkLiveness {
  return (
    isObject(value) &&
    Array.isArray(value.flash_states) &&
    value.flash_states.every(isPolarity) &&
    Array.isArray(value.left_cheek_rb_delta) &&
    value.left_cheek_rb_delta.every((delta) => inRange(delta, -1, 1)) &&
    Array.isArray(value.right_cheek_rb_delta) &&
    value.right_cheek_rb_delta.every((delta) => inRange(delta, -1, 1)) &&
    inRange(value.chromatic_correlation, -1, 1) &&
    typeof value.face_detected === "boolean"
  );
}

function isLivenessSummary(value: unknown): value is LivenessSummary {
  return (
    isObject(value) &&
    typeof value.passed === "boolean" &&
    (value.preset === "indoor" || value.preset === "dim" || value.preset === "stage_bright") &&
    inRange(value.threshold, -1, 1) &&
    inRange(value.chromatic_r, -1, 1) &&
    inRange(value.depth_confidence, 0, 1) &&
    typeof value.sensor_fusion_present === "boolean" &&
    typeof value.hardware_attested === "boolean"
  );
}

export function isCaptchaVerify(value: unknown): value is CaptchaVerifyRequest {
  if (!isObject(value)) return false;
  const hasPq = "pq_signature" in value && value.pq_signature !== undefined;
  const expectedKeys = hasPq ? 5 : 4;
  return (
    Object.keys(value).length === expectedKeys &&
    (!hasPq || isBase64(value.pq_signature, PQ_SIGNATURE_BYTES)) &&
    typeof value.session_id === "string" &&
    value.session_id.length > 0 &&
    isLiveness(value.liveness) &&
    isLivenessSummary(value.summary) &&
    isBase64(value.signature, 64)
  );
}

export function isChunk(value: unknown): value is ChunkProof {
  return (
    isObject(value) &&
    typeof value.index === "number" &&
    Number.isSafeInteger(value.index) &&
    value.index >= 0 &&
    inRange(value.start_ms, 0, Number.MAX_SAFE_INTEGER) &&
    inRange(value.end_ms, 0, Number.MAX_SAFE_INTEGER) &&
    value.end_ms > value.start_ms &&
    isHash(value.fragment_sha256) &&
    isHash(value.prev_hash) &&
    isHash(value.telemetry_hash) &&
    isHash(value.chain_hash) &&
    isLiveness(value.liveness)
  );
}

export function isManifest(value: unknown): value is ProofManifest {
  if (!isObject(value)) return false;
  const hasPqPub = "pq_pub_key" in value && value.pq_pub_key !== undefined;
  const hasPqSig = "pq_signature" in value && value.pq_signature !== undefined;
  return (
    value.protocol_version === PROTOCOL_VERSION &&
    typeof value.session_id === "string" &&
    typeof value.server_nonce === "string" &&
    typeof value.challenge_seed === "string" &&
    typeof value.captured_at_iso === "string" &&
    Number.isFinite(Date.parse(value.captured_at_iso)) &&
    isCaptureMode(value.capture_mode) &&
    isBase64(value.device_pub_key, 32) &&
    (!hasPqPub || isBase64(value.pq_pub_key, PQ_PUBLIC_KEY_BYTES)) &&
    (!hasPqSig || isBase64(value.pq_signature, PQ_SIGNATURE_BYTES)) &&
    Array.isArray(value.chunks) &&
    value.chunks.length > 0 &&
    value.chunks.every(isChunk) &&
    isHash(value.root_hash) &&
    isLivenessSummary(value.liveness_summary) &&
    isBase64(value.signature, 64)
  );
}
