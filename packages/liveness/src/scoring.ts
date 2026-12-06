// Pure, DOM-free server/verifier liveness scorer (D-011, D-016 #2, T28).
// Recomputes chromatic correlation r and physical swing ΔD from raw step-level
// (flash_states, left_cheek_rb_delta, right_cheek_rb_delta) arrays so neither
// Gate verify, Ledger finalize, nor Verifier ever trusts client-reported r/passed.

import {
  LIVENESS_THRESHOLDS,
  type ChunkLiveness,
  type FlashPolarity,
  type LivenessPreset,
} from "@hp/schema";
import { DEFAULT_MIN_DELTA_D, polarityToSignal } from "./schedule";

export interface ScoreLivenessOptions {
  /** Minimum physical chromatic swing ΔD = mean(D | S=+1) - mean(D | S=-1). Default 0.003. */
  minDeltaD?: number;
  /** Minimum active (non-neutral) flash steps required. Default 2. */
  minActiveSteps?: number;
}

export interface ScoreLivenessResult {
  readonly r: number;
  readonly deltaD: number;
  readonly threshold: number;
  readonly activeSteps: number;
  readonly passed: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Pure Pearson correlation over step-level cheek deltas vs flash polarity wave.
 * Unlike frame-level correlation, step-level scoring allows n >= 2 provided both
 * polarities (+1 and -1) are present.
 */
function stepPearson(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return 0;

  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i]!;
    sumY += ys[i]!;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }

  const denom = Math.sqrt(varX * varY);
  if (denom < 1e-12) return 0;
  return clamp(cov / denom, -1, 1);
}

/**
 * Recomputes 3D Red/Cyan photometric correlation `r` and pass/fail verdict directly from
 * raw step-level `flash_states`, `left` cheek deltas, and `right` cheek deltas.
 *
 * Used identically by:
 * - Gate verify (`POST /api/captcha/verify`)
 * - Ledger finalize (`POST /api/session/finalize`)
 * - Verifier (`verifyMp4Buffer` in `@hp/core`)
 */
export function scoreLiveness(
  flash_states: readonly FlashPolarity[],
  left: readonly number[],
  right: readonly number[],
  preset: LivenessPreset = "indoor",
  options: ScoreLivenessOptions = {},
): ScoreLivenessResult {
  const threshold = LIVENESS_THRESHOLDS[preset] ?? LIVENESS_THRESHOLDS.indoor;
  const minDeltaD = options.minDeltaD ?? DEFAULT_MIN_DELTA_D;
  const minActiveSteps = options.minActiveSteps ?? 2;

  const count = Math.min(flash_states.length, left.length, right.length);
  if (
    flash_states.length !== left.length ||
    flash_states.length !== right.length ||
    count === 0
  ) {
    return { r: 0, deltaD: 0, threshold, activeSteps: 0, passed: false };
  }

  const dVals: number[] = [];
  const sVals: number[] = [];
  let posSum = 0;
  let posN = 0;
  let negSum = 0;
  let negN = 0;

  for (let i = 0; i < count; i++) {
    const sig = polarityToSignal(flash_states[i]!);
    if (sig === 0) continue; // skip neutral calibration steps
    const l = left[i]!;
    const r = right[i]!;
    if (!Number.isFinite(l) || !Number.isFinite(r)) {
      return { r: 0, deltaD: 0, threshold, activeSteps: 0, passed: false };
    }
    const d = l - r;
    dVals.push(d);
    sVals.push(sig);
    if (sig > 0) {
      posSum += d;
      posN += 1;
    } else {
      negSum += d;
      negN += 1;
    }
  }

  const activeSteps = dVals.length;
  if (activeSteps < minActiveSteps || posN === 0 || negN === 0) {
    return { r: 0, deltaD: 0, threshold, activeSteps, passed: false };
  }

  const r = roundTo(stepPearson(dVals, sVals), 4);
  const deltaD = roundTo(posSum / posN - negSum / negN, 5);
  const passed = r >= threshold && deltaD >= minDeltaD;

  return { r, deltaD, threshold, activeSteps, passed };
}

/**
 * Concatenates raw step-level telemetry across all chunks of a witness manifest and
 * scores them with `scoreLiveness`.
 */
export function scoreManifestLiveness(
  chunks: readonly { readonly liveness: ChunkLiveness }[],
  preset: LivenessPreset = "indoor",
  options: ScoreLivenessOptions = {},
): ScoreLivenessResult & { readonly faceDetected: boolean } {
  const states: FlashPolarity[] = [];
  const left: number[] = [];
  const right: number[] = [];
  let faceDetected = false;

  for (const chunk of chunks) {
    const lv = chunk.liveness;
    if (!lv) continue;
    if (lv.face_detected) faceDetected = true;
    const len = Math.min(
      lv.flash_states.length,
      lv.left_cheek_rb_delta.length,
      lv.right_cheek_rb_delta.length,
    );
    for (let i = 0; i < len; i++) {
      states.push(lv.flash_states[i]!);
      left.push(lv.left_cheek_rb_delta[i]!);
      right.push(lv.right_cheek_rb_delta[i]!);
    }
  }

  const scored = scoreLiveness(states, left, right, preset, options);
  return {
    ...scored,
    faceDetected,
    passed: faceDetected && scored.passed,
  };
}
