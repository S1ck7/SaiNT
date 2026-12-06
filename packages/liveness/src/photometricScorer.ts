// Photometric Stereo Liveness Scorer (approach1 1.5 M2, D-011 calibration).
// 100% pure TypeScript (zero DOM) — produces @hp/schema ChunkLiveness per 2s window
// (or over the whole 5s gate window) and LivenessSummary.

import {
  CHUNK_MS,
  LIVENESS_THRESHOLDS,
  MAX_CAMERA_LAG_MS,
  type ChunkLiveness,
  type FlashPolarity,
  type FlashStep,
  type LivenessPreset,
  type LivenessSummary,
} from "@hp/schema";
import type { CheekFrameResult } from "./cheekTracker";
import { DEFAULT_MIN_DELTA_D, getPolarityAt, polarityToSignal } from "./schedule";

export interface LivenessSample {
  readonly tMs: number;
  readonly cL: number;
  readonly cR: number;
  readonly d: number;
  readonly yL?: number;
  readonly yR?: number;
  readonly faceDetected: boolean;
}

export interface PhotometricScorerOptions {
  preset?: LivenessPreset;
  maxLagMs?: number;
  lagStepMs?: number;
  minDeltaD?: number;
  chunkMs?: number;
  sensorFusionPresent?: boolean;
  hardwareAttested?: boolean;
}

export interface LagPoint {
  readonly lagMs: number;
  readonly r: number;
  readonly n: number;
}

export interface PhotometricScoreDetail {
  readonly r: number;
  readonly bestLagMs: number;
  readonly rLeft: number;
  readonly rRight: number;
  readonly deltaD: number;
  readonly snr: number;
  readonly depthConfidence: number;
  readonly threshold: number;
  readonly preset: LivenessPreset;
  readonly passed: boolean;
  readonly amplitudeOk: boolean;
  readonly activeSampleCount: number;
  readonly faceCoverage: number;
  readonly baseline: { readonly cL: number; readonly cR: number; readonly d: number };
  readonly lagCurve: readonly LagPoint[];
  readonly perChunk: readonly ChunkLiveness[];
  readonly wholeWindow: ChunkLiveness;
  readonly summary: LivenessSummary;
}

/** Normalized Red-Blue chromaticity index: C = (R - B) / (R + B + 1). */
export function computeChromaticity(r: number, b: number): number {
  return (r - b) / (r + b + 1);
}

/** Standard Pearson correlation coefficient clamped to [-1, 1]. */
export function pearsonCorrelation(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;

  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }

  const denom = Math.sqrt(varX * varY);
  if (denom < 1e-12) return 0;
  return clamp(cov / denom, -1, 1);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function computeBaseline(
  validSamples: readonly LivenessSample[],
  schedule: readonly FlashStep[],
): { cL: number; cR: number; d: number } {
  if (validSamples.length === 0) return { cL: 0, cR: 0, d: 0 };
  const neutral = validSamples.filter((s) => getPolarityAt(schedule, s.tMs) === "neutral");
  const pool = neutral.length > 0 ? neutral : validSamples;
  const cL = pool.reduce((acc, s) => acc + s.cL, 0) / pool.length;
  const cR = pool.reduce((acc, s) => acc + s.cR, 0) / pool.length;
  return { cL, cR, d: cL - cR };
}

/**
 * Builds a single `@hp/schema` ChunkLiveness record covering `[startMs, endMs)`.
 * Deltas are baseline-subtracted and clamped to `[-1, 1]` to satisfy API validation.
 */
export function buildWindowLiveness(
  samples: readonly LivenessSample[],
  schedule: readonly FlashStep[],
  startMs: number,
  endMs: number,
  lagMs: number,
  baseCL: number,
  baseCR: number,
  overrideCorrelation?: number,
): ChunkLiveness {
  const stepsInWindow = schedule.filter(
    (step) => step.start_ms + step.duration_ms > startMs && step.start_ms < endMs,
  );

  const flash_states: FlashPolarity[] = [];
  const left_cheek_rb_delta: number[] = [];
  const right_cheek_rb_delta: number[] = [];

  for (const step of stepsInWindow) {
    const winStart = Math.max(startMs, step.start_ms) + lagMs;
    const winEnd = Math.min(endMs, step.start_ms + step.duration_ms) + lagMs;
    const stepSamples = samples.filter(
      (s) => s.faceDetected && s.tMs >= winStart && s.tMs < winEnd,
    );

    flash_states.push(step.polarity);
    if (stepSamples.length > 0) {
      const avgL = stepSamples.reduce((a, s) => a + s.cL, 0) / stepSamples.length - baseCL;
      const avgR = stepSamples.reduce((a, s) => a + s.cR, 0) / stepSamples.length - baseCR;
      left_cheek_rb_delta.push(roundTo(clamp(avgL, -1, 1), 5));
      right_cheek_rb_delta.push(roundTo(clamp(avgR, -1, 1), 5));
    } else {
      left_cheek_rb_delta.push(0);
      right_cheek_rb_delta.push(0);
    }
  }

  const windowSamples = samples.filter(
    (s) => s.faceDetected && s.tMs >= startMs && s.tMs < endMs,
  );

  let r = overrideCorrelation;
  if (r === undefined) {
    const dVals: number[] = [];
    const sVals: number[] = [];
    for (const s of windowSamples) {
      const sig = polarityToSignal(getPolarityAt(schedule, s.tMs - lagMs));
      if (sig === 0) continue;
      dVals.push(s.d);
      sVals.push(sig);
    }
    r = pearsonCorrelation(dVals, sVals);
  }

  return {
    flash_states,
    left_cheek_rb_delta,
    right_cheek_rb_delta,
    chromatic_correlation: roundTo(clamp(r, -1, 1), 4),
    face_detected: windowSamples.length > 0,
  };
}

/**
 * Pure lag-adjusted photometric stereo scorer.
 * Searches camera pipeline lag `τ ∈ [0, maxLagMs]` (default 0..300ms, 10ms step)
 * maximizing SIGNED Pearson `r` of `D(t) = C_L - C_R` vs `S(t - τ)`.
 */
export function scorePhotometricLiveness(
  samples: readonly LivenessSample[],
  schedule: readonly FlashStep[],
  options: PhotometricScorerOptions = {},
): PhotometricScoreDetail {
  const maxLagMs = options.maxLagMs ?? MAX_CAMERA_LAG_MS;
  const lagStepMs = options.lagStepMs ?? 10;
  const preset: LivenessPreset = options.preset ?? "indoor";
  const threshold = LIVENESS_THRESHOLDS[preset] ?? LIVENESS_THRESHOLDS.indoor;
  const minDeltaD = options.minDeltaD ?? DEFAULT_MIN_DELTA_D;
  const chunkMs = options.chunkMs ?? CHUNK_MS;
  const sensorFusionPresent = options.sensorFusionPresent ?? false;
  const hardwareAttested = options.hardwareAttested ?? false;

  const validSamples = samples.filter((s) => s.faceDetected && Number.isFinite(s.d));
  const baseline = computeBaseline(validSamples, schedule);

  const scheduleEndMs =
    schedule.length > 0
      ? schedule[schedule.length - 1].start_ms + schedule[schedule.length - 1].duration_ms
      : 0;
  const lastSampleMs = samples.length > 0 ? samples[samples.length - 1].tMs : 0;
  const observedEndMs = Math.max(lastSampleMs + 1, scheduleEndMs > 0 ? Math.min(scheduleEndMs, Math.ceil((lastSampleMs + 1) / chunkMs) * chunkMs) : 0);

  if (validSamples.length < 6) {
    const emptyWindow = buildWindowLiveness(
      samples,
      schedule,
      0,
      scheduleEndMs || observedEndMs,
      0,
      baseline.cL,
      baseline.cR,
      0,
    );
    const summary: LivenessSummary = {
      passed: false,
      preset,
      threshold,
      chromatic_r: 0,
      depth_confidence: 0,
      sensor_fusion_present: sensorFusionPresent,
      hardware_attested: hardwareAttested,
    };
    return {
      r: 0,
      bestLagMs: 0,
      rLeft: 0,
      rRight: 0,
      deltaD: 0,
      snr: 0,
      depthConfidence: 0,
      threshold,
      preset,
      passed: false,
      amplitudeOk: false,
      activeSampleCount: 0,
      faceCoverage: samples.length > 0 ? roundTo(validSamples.length / samples.length, 3) : 0,
      baseline: {
        cL: roundTo(baseline.cL, 5),
        cR: roundTo(baseline.cR, 5),
        d: roundTo(baseline.d, 5),
      },
      lagCurve: [],
      perChunk: [],
      wholeWindow: emptyWindow,
      summary,
    };
  }

  let bestR = -Infinity;
  let bestLagMs = 0;
  let bestAligned: {
    dVals: number[];
    sVals: number[];
    cLVals: number[];
    cRVals: number[];
  } | null = null;
  const lagCurve: LagPoint[] = [];
  const candidates: Array<{
    lagMs: number;
    r: number;
    aligned: { dVals: number[]; sVals: number[]; cLVals: number[]; cRVals: number[] };
  }> = [];

  for (let lagMs = 0; lagMs <= maxLagMs; lagMs += lagStepMs) {
    const dVals: number[] = [];
    const sVals: number[] = [];
    const cLVals: number[] = [];
    const cRVals: number[] = [];

    for (let i = 0; i < validSamples.length; i++) {
      const sample = validSamples[i];
      const shiftedT = sample.tMs - lagMs;
      if (shiftedT < 0) continue;
      const sig = polarityToSignal(getPolarityAt(schedule, shiftedT));
      if (sig === 0) continue;

      dVals.push(sample.d);
      sVals.push(sig);
      cLVals.push(sample.cL);
      cRVals.push(sample.cR);
    }

    const r = pearsonCorrelation(dVals, sVals);
    lagCurve.push({ lagMs, r, n: dVals.length });

    if (dVals.length >= 6) {
      candidates.push({ lagMs, r, aligned: { dVals, sVals, cLVals, cRVals } });
      if (r > bestR) {
        bestR = r;
      }
    }
  }

  const tied = candidates.filter((c) => c.r >= bestR - 1e-6);
  if (tied.length > 0 && Number.isFinite(bestR)) {
    const mid = tied[Math.floor(tied.length / 2)];
    bestR = mid.r;
    bestLagMs = mid.lagMs;
    bestAligned = mid.aligned;
  }

  if (!bestAligned || !Number.isFinite(bestR)) {
    bestR = 0;
    bestLagMs = 0;
    bestAligned = { dVals: [], sVals: [], cLVals: [], cRVals: [] };
  }

  const { dVals, sVals, cLVals, cRVals } = bestAligned;
  const negSVals = sVals.map((s) => -s);
  const rLeft = pearsonCorrelation(cLVals, sVals);
  const rRight = pearsonCorrelation(cRVals, negSVals);

  let posSum = 0;
  let posN = 0;
  let negSum = 0;
  let negN = 0;
  for (let i = 0; i < dVals.length; i++) {
    if (sVals[i] > 0) {
      posSum += dVals[i];
      posN += 1;
    } else if (sVals[i] < 0) {
      negSum += dVals[i];
      negN += 1;
    }
  }

  const meanPos = posN > 0 ? posSum / posN : 0;
  const meanNeg = negN > 0 ? negSum / negN : 0;
  const deltaD = posN > 0 && negN > 0 ? meanPos - meanNeg : 0;

  let residSq = 0;
  for (let i = 0; i < dVals.length; i++) {
    const target = sVals[i] > 0 ? meanPos : meanNeg;
    const err = dVals[i] - target;
    residSq += err * err;
  }
  const noiseStd = dVals.length > 2 ? Math.sqrt(residSq / (dVals.length - 2)) : 0;
  const snr = noiseStd > 1e-9 ? deltaD / (2 * noiseStd) : 0;

  const amplitudeFactor = clamp(deltaD / (minDeltaD * 2), 0, 1);
  const rNorm = Math.max(0, bestR);
  const depthConfidence = roundTo(clamp(rNorm * (0.7 + 0.3 * amplitudeFactor), 0, 1), 3);
  const amplitudeOk = deltaD >= minDeltaD;
  const passed = bestR >= threshold && amplitudeOk;

  const roundedR = roundTo(clamp(bestR, -1, 1), 4);

  // Per-chunk ChunkLiveness across the observed recording duration
  const perChunk: ChunkLiveness[] = [];
  const totalForChunks = observedEndMs > 0 ? observedEndMs : scheduleEndMs;
  const numChunks = Math.ceil(totalForChunks / chunkMs);
  for (let idx = 0; idx < numChunks; idx++) {
    const startMs = idx * chunkMs;
    const endMs = startMs + chunkMs;
    perChunk.push(
      buildWindowLiveness(samples, schedule, startMs, endMs, bestLagMs, baseline.cL, baseline.cR),
    );
  }

  // Whole-window ChunkLiveness (matches POST /api/captcha/verify over GATE_CAPTURE_MS)
  const wholeEndMs = scheduleEndMs > 0 ? scheduleEndMs : totalForChunks;
  const wholeWindow = buildWindowLiveness(
    samples,
    schedule,
    0,
    wholeEndMs,
    bestLagMs,
    baseline.cL,
    baseline.cR,
    roundedR,
  );

  const summary: LivenessSummary = {
    passed,
    preset,
    threshold,
    chromatic_r: roundedR,
    depth_confidence: depthConfidence,
    sensor_fusion_present: sensorFusionPresent,
    hardware_attested: hardwareAttested,
  };

  return {
    r: roundedR,
    bestLagMs,
    rLeft: roundTo(rLeft, 4),
    rRight: roundTo(rRight, 4),
    deltaD: roundTo(deltaD, 5),
    snr: roundTo(snr, 3),
    depthConfidence,
    threshold,
    preset,
    passed,
    amplitudeOk,
    activeSampleCount: dVals.length,
    faceCoverage: roundTo(validSamples.length / Math.max(1, samples.length), 3),
    baseline: {
      cL: roundTo(baseline.cL, 5),
      cR: roundTo(baseline.cR, 5),
      d: roundTo(baseline.d, 5),
    },
    lagCurve,
    perChunk,
    wholeWindow,
    summary,
  };
}

/**
 * Stateful streaming wrapper around `scorePhotometricLiveness` for Capture and Gate.
 */
export class PhotometricScorer {
  private readonly schedule: readonly FlashStep[];
  private options: PhotometricScorerOptions;
  private readonly samples: LivenessSample[] = [];

  constructor(schedule: readonly FlashStep[], options: PhotometricScorerOptions = {}) {
    this.schedule = schedule;
    this.options = { ...options };
  }

  setPreset(preset: LivenessPreset): void {
    this.options.preset = preset;
  }

  reset(): void {
    this.samples.length = 0;
  }

  addSample(sample: LivenessSample): void {
    this.samples.push(sample);
  }

  /** Convenience adapter accepting a CheekTracker frame result directly. */
  addFrame(
    tMs: number,
    frame: Pick<CheekFrameResult, "faceDetected" | "cL" | "cR" | "d" | "leftRgb" | "rightRgb">,
  ): void {
    this.samples.push({
      tMs,
      cL: frame.cL,
      cR: frame.cR,
      d: frame.d,
      yL: frame.leftRgb?.y,
      yR: frame.rightRgb?.y,
      faceDetected: frame.faceDetected,
    });
  }

  getSamples(): readonly LivenessSample[] {
    return this.samples;
  }

  /**
   * Scores one recording chunk `[startMs, endMs)` live as fragments finalize (T12 Capture).
   * Uses the current best lag estimated from all samples collected so far (unless `lagMs` is given).
   */
  scoreChunk(startMs: number, endMs: number, lagMs?: number): ChunkLiveness {
    const valid = this.samples.filter((s) => s.faceDetected && Number.isFinite(s.d));
    const baseline = computeBaseline(valid, this.schedule);
    const resolvedLag =
      lagMs ?? (valid.length >= 6 ? scorePhotometricLiveness(this.samples, this.schedule, this.options).bestLagMs : 150);

    return buildWindowLiveness(
      this.samples,
      this.schedule,
      startMs,
      endMs,
      resolvedLag,
      baseline.cL,
      baseline.cR,
    );
  }

  /**
   * Computes final session summary + full diagnostics (T12 finalize & T13 Gate verify).
   */
  finalize(overrides?: Partial<PhotometricScorerOptions>): PhotometricScoreDetail {
    return scorePhotometricLiveness(this.samples, this.schedule, {
      ...this.options,
      ...overrides,
    });
  }
}
