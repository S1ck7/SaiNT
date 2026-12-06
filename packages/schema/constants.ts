// Shared protocol constants used by the browser and API.

export const PROTOCOL_VERSION = "1.0" as const;

/** 16-byte usertype of our MP4 `uuid` box (approach1 1.4 A), lowercase hex. */
export const PROOF_UUID_HEX = "a3f1c2e47b9d4e2a9c5f2080b0d1e5a7";
export const PROOF_UUID_BYTES = Uint8Array.from(
  PROOF_UUID_HEX.match(/../g)!.map((h) => parseInt(h, 16)),
);

/** Each fMP4 fragment (moof+mdat) = one chunk = one hash-chain block. */
export const CHUNK_MS = 2000;

/** Red/Cyan flash timing (approach1 1.5 M2). */
export const FLASH_CALIBRATION_MS = 1000; // neutral before the first flash
export const FLASH_STEP_MS = 600;
/** Max camera-pipeline lag searched by the lag-adjusted correlation. */
export const MAX_CAMERA_LAG_MS = 300;

export type LivenessPreset = "indoor" | "dim" | "stage_bright";
/** Minimum Pearson correlation by lighting preset. */
export const LIVENESS_THRESHOLDS: Record<LivenessPreset, number> = {
  indoor: 0.55,
  dim: 0.45,
  stage_bright: 0.5,
};

/**
 * Witness recordings (/record, /dev/capture): red/cyan flashes only during the first WITNESS_FLASH_MS
 * (calibration included), then neutral for the rest (Alex 07:30, needs a master decision note).
 * Neutral steps are skipped by the scorer, so a long plain recording does not dilute the liveness r.
 */
export const WITNESS_FLASH_MS = 4000; // Alex 07:55: 4 s (1 s calibration + 5 red/cyan steps)
/** /record auto-stop (was 4 chunks = 8 s). */
export const RECORD_MAX_MS = 120_000;

/** CAPTCHA 2080 gate mode (Add-on #1). */
export const GATE_CAPTURE_MS = 5000;
export const GATE_TOKEN_TTL_S = 300;

export const TAMPER_ATTACKS = ["swap-audio", "modify-frame", "splice-cut", "tiktok-reencode"] as const;
export type TamperAttack = (typeof TAMPER_ATTACKS)[number];

/** Paths are relative to the web origin; Vite proxies /api and /ws to the api. */
export const API_ROUTES = {
  health: "/api/health",
  sessionInit: "/api/session/init",
  sessionFinalize: "/api/session/finalize",
  proof: (sessionId: string) => `/api/proof/${sessionId}`,
  notarizeWs: (sessionId: string) => `/ws/notarize/${sessionId}`,
  tamper: (attack: TamperAttack) => `/api/tamper/${attack}`,
  captchaVerify: "/api/captcha/verify",
  lookupSoft: "/api/lookup-soft",
} as const;
