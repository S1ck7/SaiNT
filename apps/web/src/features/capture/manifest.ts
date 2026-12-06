/*
 * Pure helpers that turn a finished hash chain into an UnsignedManifest.
 * Liveness is a placeholder until T12 plugs in @hp/liveness via CaptureOptions.liveness.
 */
import {
  LIVENESS_THRESHOLDS,
  PROTOCOL_VERSION,
  type ChunkLiveness,
  type ChunkProof,
  type FlashStep,
  type LivenessSummary,
  type UnsignedManifest,
} from "@hp/schema";

/** Flash polarities of the schedule steps that overlap [start_ms, end_ms). */
export function flashStatesIn(schedule: FlashStep[], start_ms: number, end_ms: number): ChunkLiveness["flash_states"] {
  return schedule.filter((s) => s.start_ms < end_ms && s.start_ms + s.duration_ms > start_ms).map((s) => s.polarity);
}

/** Honest placeholder: no measurement yet, so no correlation and no face. */
export function placeholderLiveness(schedule: FlashStep[], start_ms: number, end_ms: number): ChunkLiveness {
  const flash_states = flashStatesIn(schedule, start_ms, end_ms);
  return {
    flash_states,
    left_cheek_rb_delta: flash_states.map(() => 0),
    right_cheek_rb_delta: flash_states.map(() => 0),
    chromatic_correlation: 0,
    face_detected: false,
  };
}

/** Placeholder summary: liveness not measured, so it does not pass (verifier shows FAILED LIVENESS until T12). */
export const PLACEHOLDER_SUMMARY: LivenessSummary = {
  passed: false,
  preset: "indoor",
  threshold: LIVENESS_THRESHOLDS.indoor,
  chromatic_r: 0,
  depth_confidence: 0,
  sensor_fusion_present: false,
  hardware_attested: false,
};

export interface ManifestInput {
  session_id: string;
  server_nonce: string;
  challenge_seed: string;
  device_pub_key: string;
  captured_at_iso: string;
  chunks: ChunkProof[];
  root_hash: string;
  liveness_summary: LivenessSummary;
  extensions?: Record<string, unknown>;
}

export function buildUnsignedManifest(input: ManifestInput): UnsignedManifest {
  const manifest: UnsignedManifest = {
    protocol_version: PROTOCOL_VERSION,
    session_id: input.session_id,
    server_nonce: input.server_nonce,
    challenge_seed: input.challenge_seed,
    captured_at_iso: input.captured_at_iso,
    capture_mode: "web_desktop",
    device_pub_key: input.device_pub_key,
    chunks: input.chunks,
    root_hash: input.root_hash,
    liveness_summary: input.liveness_summary,
  };
  if (input.extensions) manifest.extensions = input.extensions;
  return manifest;
}

export function recordingFileName(sessionId: string, capturedAtIso: string): string {
  const stamp = capturedAtIso.replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z");
  return `hp2080-${stamp}-${sessionId.slice(0, 8)}.mp4`;
}
