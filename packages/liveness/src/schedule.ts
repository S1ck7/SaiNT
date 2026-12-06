// Deterministic Red/Cyan iso-luminant flash schedule & D-011 colour palettes.
// 100% pure TypeScript with zero DOM dependencies so Node (apps/api) and browser (apps/web)
// generate identical FlashStep[] schedules from the same challenge_seed.

import {
  FLASH_CALIBRATION_MS,
  FLASH_STEP_MS,
  type FlashPolarity,
  type FlashStep,
} from "@hp/schema";

export type FlashPaletteKey = "max_flux" | "iso_exact";

export interface FlashPalette {
  readonly label: string;
  readonly red: string;
  readonly cyan: string;
  readonly neutral: string;
}

export interface PanelColors {
  readonly left: string;
  readonly right: string;
}

/**
 * calibrated palettes:
 * - "max_flux" (default): Pure Red (#ff0000) + Pure Cyan (#00ffff), neutral light grey (#bababa).
 *   white neutral was ~2x brighter than red+cyan, so the camera exposed for it and the face went dark
 *   at the flash (real phones denied 5/5); #bababa keeps the total light the same as a red/cyan step.
 *   Total screen luminance across L+R is constant on every L<->R swap while maximizing SNR.
 * - "iso_exact": Equal Rec.709 luminance per individual panel (Y ≈ 0.213):
 *   Red (#ff0000), Cyan (#008e8e), neutral (#808080).
 */
export const FLASH_PALETTES: Record<FlashPaletteKey, FlashPalette> = {
  max_flux: {
    label: "Max-Flux Balanced (Const Total Y)",
    red: "#ff0000",
    cyan: "#00ffff",
    neutral: "#bababa",
  },
  iso_exact: {
    label: "Strict Iso-Luminant (Equal Panel Y)",
    red: "#ff0000",
    cyan: "#008e8e",
    neutral: "#808080",
  },
};

export const IDLE_PANEL_COLOR = "#bababa"; // same light as a flash step (T71); not the old dark blue

/** physical chromatic swing floor: mean(D | S=+1) - mean(D | S=-1). */
export const DEFAULT_MIN_DELTA_D = 0.003;

/** FNV-1a 32-bit hash of a UTF-8 string seed. */
export function hashSeed(seed: string): number {
  let state = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    state = Math.imul(state ^ seed.charCodeAt(i), 0x01000193);
  }
  return state >>> 0;
}

/** Deterministic Mulberry32 PRNG yielding floats in [0, 1). */
export function createPrng(seed: string): () => number {
  let state = hashSeed(seed) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export interface FlashScheduleOptions {
  stepMs?: number;
  calibrationMs?: number;
  /** Steps starting at or after this time are "neutral" (no flash). Default: flashes for the whole duration. */
  activeMs?: number;
}

/**
 * Generates a deterministic FlashStep[] schedule from `seed` covering `durationMs`.
 * Starts with `calibrationMs` (default 1000ms) of "neutral", followed by `stepMs` (default 600ms)
 * alternating polarities capped at a maximum streak of 2 identical consecutive steps.
 *
 * Byte-for-step identical to the server schedule in apps/api/src/ledgerProtocol.ts.
 */
export function flashScheduleFromSeed(
  seed: string,
  durationMs = 60_000,
  options: FlashScheduleOptions = {},
): FlashStep[] {
  const stepMs = options.stepMs ?? FLASH_STEP_MS;
  const calibrationMs = options.calibrationMs ?? FLASH_CALIBRATION_MS;
  if (durationMs <= 0) return [];

  const next = createPrng(seed);
  const schedule: FlashStep[] = [];
  let cursor = 0;

  if (calibrationMs > 0) {
    const dur = Math.min(calibrationMs, durationMs);
    schedule.push({ polarity: "neutral", start_ms: 0, duration_ms: dur });
    cursor += dur;
  }

  const red: FlashPolarity = "left_red_right_cyan";
  const cyan: FlashPolarity = "left_cyan_right_red";
  let previous: FlashPolarity = "neutral";
  let streak = 0;

  const activeMs = options.activeMs ?? Infinity;
  while (cursor < durationMs) {
    if (cursor >= activeMs) {
      // Same step grid as the flashes, so every chunk still lists its steps (the server compares them).
      schedule.push({ polarity: "neutral", start_ms: cursor, duration_ms: Math.min(stepMs, durationMs - cursor) });
      cursor += stepMs;
      continue;
    }
    const polarity: FlashPolarity =
      streak === 2 ? (previous === red ? cyan : red) : next() < 0.5 ? red : cyan;
    streak = polarity === previous ? streak + 1 : 1;
    previous = polarity;
    schedule.push({
      polarity,
      start_ms: cursor,
      duration_ms: Math.min(stepMs, durationMs - cursor),
    });
    cursor += stepMs;
  }

  return schedule;
}

/**
 * Witness (/record, /dev/capture) schedule: fully neutral (D-036, activeMs = 0), covering at
 * least `durationMs` (and never less than 60 s). Client and server both use this for witness sessions.
 */
export function witnessFlashSchedule(seed: string, durationMs = 60_000): FlashStep[] {
  return flashScheduleFromSeed(seed, Math.max(60_000, durationMs), { activeMs: 0 });
}

/** Returns the FlashPolarity active at `elapsedMs` from schedule start. */
export function getPolarityAt(
  schedule: readonly FlashStep[],
  elapsedMs: number,
): FlashPolarity {
  if (schedule.length === 0 || elapsedMs < 0) return "neutral";
  for (let i = 0; i < schedule.length; i++) {
    const step = schedule[i];
    if (elapsedMs >= step.start_ms && elapsedMs < step.start_ms + step.duration_ms) {
      return step.polarity;
    }
  }
  return "neutral";
}

/**
 * Maps FlashPolarity to expected D(t) = C_L - C_R sign:
 *   left_red_right_cyan -> +1
 *   left_cyan_right_red -> -1
 *   neutral             ->  0
 */
export function polarityToSignal(polarity: FlashPolarity): -1 | 0 | 1 {
  if (polarity === "left_red_right_cyan") return 1;
  if (polarity === "left_cyan_right_red") return -1;
  return 0;
}

/** Returns CSS colours for Left and Right screen panels given polarity & palette. */
export function getPanelColors(
  polarity: FlashPolarity | null,
  paletteKey: FlashPaletteKey = "max_flux",
): PanelColors {
  if (polarity === null) {
    return { left: IDLE_PANEL_COLOR, right: IDLE_PANEL_COLOR };
  }
  const palette = FLASH_PALETTES[paletteKey] ?? FLASH_PALETTES.max_flux;
  if (polarity === "left_red_right_cyan") {
    return { left: palette.red, right: palette.cyan };
  }
  if (polarity === "left_cyan_right_red") {
    return { left: palette.cyan, right: palette.red };
  }
  return { left: palette.neutral, right: palette.neutral };
}
