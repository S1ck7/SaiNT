// Acoustic Chime Room-Loopback Check.
// 100% pure TypeScript (zero DOM) — shared by browser (@hp/web CAPTCHA widget) and Node (apps/api).
//
// Proves a real speaker + microphone in a real room (anti-injection) during the 5s CAPTCHA flash:
//   1. `acousticCodeFromSeed(seed)` derives a deterministic 6-tone sequence in 2–4 kHz from `challenge_seed`.
//   2. Browser plays the short, pleasant chime (~1.7s) and records the mic with all processing off.
//   3. `analyzeAcousticRecording(...)` detects per-symbol Goertzel energies, speaker-to-mic delay,
//      and post-tone room echo/reverb energy locally — raw audio never leaves the browser.
//   4. `verifyAcousticTelemetry(seed, payload)` recomputes pass/fail on the server against
//      the seed-derived code, ignoring any client-supplied verdict flag.

import { createPrng } from "./schedule";

/**
 * Six well-spaced musical tones strictly within 2–4 kHz (C7, D7, E7, G7, A7, B7).
 * Minimum adjacent spacing is 256 Hz so a 76ms Hann-windowed Goertzel filter achieves > 30 dB
 * adjacent-channel isolation while sounding like a soft chime.
 */
export const ACOUSTIC_FREQUENCIES_HZ = [2093, 2349, 2637, 3136, 3520, 3951] as const;

export const ACOUSTIC_SYMBOL_COUNT = 6;
export const ACOUSTIC_START_OFFSET_MS = 700;
export const ACOUSTIC_TONE_MS = 100;
export const ACOUSTIC_GAP_MS = 220;
export const ACOUSTIC_RAMP_MS = 12;

export const ACOUSTIC_MIN_DELAY_MS = 4;
export const ACOUSTIC_MAX_DELAY_MS = 700; // D-027: Android audio pipeline latency measured up to ~400 ms
export const ACOUSTIC_MIN_MATCHED_SYMBOLS = 5;
export const ACOUSTIC_MIN_MEAN_SCORE = 0.5;
export const ACOUSTIC_MIN_ECHO_ENERGY = 0.00015;
export const ACOUSTIC_MAX_ECHO_ENERGY = 0.75;
export const ACOUSTIC_MIN_ECHO_SNR = 2.0;

export type AcousticCheckMode = "off" | "advisory" | "enforce";

export interface AcousticToneSpec {
  readonly index: number;
  readonly symbol: number; // 0..ACOUSTIC_FREQUENCIES_HZ.length - 1
  readonly freq_hz: number;
  readonly start_ms: number;
  readonly duration_ms: number;
}

export interface AcousticCode {
  readonly frequencies_hz: readonly number[];
  readonly symbols: readonly number[];
  readonly tones: readonly AcousticToneSpec[];
  readonly start_offset_ms: number;
  readonly tone_ms: number;
  readonly gap_ms: number;
  readonly total_end_ms: number;
}

/**
 * Signed payload sent inside `CaptchaVerifyRequest.extensions.acoustic`.
 * Raw audio stays in browser RAM; only compact Goertzel slot scores, measured delay,
 * and post-tone room echo metrics are transmitted.
 */
export interface AcousticTelemetry {
  /** Per-slot normalized Goertzel magnitudes across all alphabet frequencies (K x M, each in [0, 1]). */
  readonly slot_scores: readonly (readonly number[])[];
  /** Dominance score for each expected slot (for debugging/observability; server recomputes from slot_scores). */
  readonly symbol_scores: readonly number[];
  /** Measured speaker-to-mic round-trip + acoustic delay in milliseconds. */
  readonly delay_ms: number;
  /** Mean excess post-tone echo/reverb power ratio (E_tail - E_noise) / E_direct across tones. */
  readonly echo_energy: number;
  /** Mean tail-to-noise power ratio at tone frequency during the post-tone echo window. */
  readonly echo_snr: number;
  /** Sample rate used by the browser audio capture (Hz). */
  readonly sample_rate: number;
}

export interface AcousticScoreOptions {
  minMatchedSymbols?: number;
  minMeanScore?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
  minEchoEnergy?: number;
  maxEchoEnergy?: number;
  minEchoSnr?: number;
}

export interface AcousticVerifyResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly matched_symbols: number;
  readonly total_symbols: number;
  readonly mean_score: number;
  readonly delay_ms: number;
  readonly echo_energy: number;
  readonly echo_snr: number;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Parses `CHECK_ACOUSTIC` env value per D-023 (defaults to "advisory"). */
export function parseAcousticCheckMode(raw: string | undefined): AcousticCheckMode {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized === "off" || normalized === "enforce" || normalized === "advisory") {
    return normalized;
  }
  return "advisory";
}

/**
 * Deterministically derives the 6-tone 2–4 kHz chime sequence from `challenge_seed`.
 * Guarantees no two consecutive tones share the same frequency so every transition has a crisp
 * onset and unambiguous post-tone reverb tail.
 */
export function acousticCodeFromSeed(seed: string): AcousticCode {
  const next = createPrng(`hp-acoustic:${seed}`);
  const alphabetSize = ACOUSTIC_FREQUENCIES_HZ.length;
  const symbols: number[] = [];
  const tones: AcousticToneSpec[] = [];

  const slotMs = ACOUSTIC_TONE_MS + ACOUSTIC_GAP_MS;
  let prev = -1;
  for (let i = 0; i < ACOUSTIC_SYMBOL_COUNT; i++) {
    let symbol = Math.floor(next() * alphabetSize);
    if (symbol === prev) {
      symbol = (symbol + 1 + Math.floor(next() * (alphabetSize - 1))) % alphabetSize;
    }
    prev = symbol;
    symbols.push(symbol);
    tones.push({
      index: i,
      symbol,
      freq_hz: ACOUSTIC_FREQUENCIES_HZ[symbol]!,
      start_ms: ACOUSTIC_START_OFFSET_MS + i * slotMs,
      duration_ms: ACOUSTIC_TONE_MS,
    });
  }

  const last = tones[tones.length - 1]!;
  return {
    frequencies_hz: ACOUSTIC_FREQUENCIES_HZ,
    symbols,
    tones,
    start_offset_ms: ACOUSTIC_START_OFFSET_MS,
    tone_ms: ACOUSTIC_TONE_MS,
    gap_ms: ACOUSTIC_GAP_MS,
    total_end_ms: last.start_ms + last.duration_ms,
  };
}

/**
 * Hann-windowed Goertzel power estimate at `freqHz` over `samples[startIdx .. startIdx + length)`.
 * Normalized by window sum squared so power values are independent of window length.
 */
export function goertzelPower(
  samples: ArrayLike<number>,
  startIdx: number,
  length: number,
  freqHz: number,
  sampleRate: number,
): number {
  const start = Math.max(0, Math.floor(startIdx));
  const end = Math.min(samples.length, start + Math.max(0, Math.floor(length)));
  const n = end - start;
  if (n < 8 || sampleRate <= 0 || freqHz <= 0 || freqHz >= sampleRate / 2) return 0;

  const omega = (2 * Math.PI * freqHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  const invDenom = n > 1 ? (2 * Math.PI) / (n - 1) : 0;

  let s1 = 0;
  let s2 = 0;
  let weightSum = 0;

  for (let i = 0; i < n; i++) {
    const w = 0.5 * (1 - Math.cos(invDenom * i));
    weightSum += w;
    const x = (samples[start + i] ?? 0) * w;
    const s0 = x + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }

  if (weightSum < 1e-9) return 0;
  const power = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
  // Normalize so a unit-amplitude sine wave yields power ≈ 0.25 regardless of window length N.
  return power / (weightSum * weightSum);
}

/**
 * Synthesizes a mono Float32Array containing the soft raised-cosine chime for `code`.
 * Used both by the browser Web Audio player (AudioBufferSourceNode) and unit tests.
 */
export function synthesizeAcousticChime(
  code: AcousticCode,
  sampleRate: number,
  options: {
    durationMs?: number;
    gain?: number;
    delayMs?: number;
    echoTaps?: readonly { readonly delayMs: number; readonly gain: number }[];
    noiseRms?: number;
    noiseSeed?: string;
  } = {},
): Float32Array {
  const durationMs = options.durationMs ?? Math.max(code.total_end_ms + 600, 3500);
  const gain = options.gain ?? 0.16;
  const baseDelayMs = options.delayMs ?? 0;
  const totalSamples = Math.max(1, Math.round((durationMs / 1000) * sampleRate));
  const dry = new Float32Array(totalSamples);

  const rampSamples = Math.max(1, Math.round((ACOUSTIC_RAMP_MS / 1000) * sampleRate));

  for (const tone of code.tones) {
    const startSample = Math.round(((tone.start_ms + baseDelayMs) / 1000) * sampleRate);
    const toneSamples = Math.round((tone.duration_ms / 1000) * sampleRate);
    const omega = (2 * Math.PI * tone.freq_hz) / sampleRate;

    for (let i = 0; i < toneSamples; i++) {
      const idx = startSample + i;
      if (idx < 0 || idx >= totalSamples) continue;

      let env = 1;
      if (i < rampSamples) {
        env = 0.5 * (1 - Math.cos((Math.PI * i) / rampSamples));
      } else if (i >= toneSamples - rampSamples) {
        const rem = toneSamples - 1 - i;
        env = 0.5 * (1 - Math.cos((Math.PI * rem) / rampSamples));
      }

      // Subtle 2nd-order warmth stays negligible vs main 2-4 kHz fundamental; pure sine keeps spectrum crisp
      dry[idx] += gain * env * Math.sin(omega * i);
    }
  }

  const out = new Float32Array(dry);

  if (options.echoTaps && options.echoTaps.length > 0) {
    for (const tap of options.echoTaps) {
      const offset = Math.round((tap.delayMs / 1000) * sampleRate);
      if (offset <= 0) continue;
      for (let i = offset; i < totalSamples; i++) {
        out[i] += dry[i - offset]! * tap.gain;
      }
    }
  }

  if (options.noiseRms && options.noiseRms > 0) {
    const rng = createPrng(options.noiseSeed ?? "acoustic-noise");
    for (let i = 0; i < totalSamples; i++) {
      // Approximate Gaussian via sum of 3 uniform variates (unit variance)
      const g = (rng() + rng() + rng() - 1.5) * 2;
      out[i] += g * options.noiseRms;
    }
  }

  return out;
}

/**
 * Estimates speaker-to-mic leading-edge delay (ms):
 *   1. Coarse 5ms matched-filter scan across `[0, maxSearchMs]` locates the tone cluster.
 *   2. Fine 1ms leading-edge onset search walks backward with a 16ms Hann-windowed Goertzel
 *      to find the direct-path arrival (25% of peak power, adjusted for the half-ramp) so room
 *      reflections cannot pull the measured delay late and 0ms digital loopback is caught accurately.
 */
function estimateDelayMs(
  samples: ArrayLike<number>,
  sampleRate: number,
  code: AcousticCode,
  maxSearchMs: number,
): number {
  const freqs = code.frequencies_hz;
  const trimMs = ACOUSTIC_RAMP_MS;
  const innerLen = Math.round(((code.tone_ms - 2 * trimMs) / 1000) * sampleRate);
  if (innerLen < 16) return 0;

  const evalLag = (lagMs: number): number => {
    let contrastSum = 0;
    for (const tone of code.tones) {
      const startSample = Math.round(((tone.start_ms + lagMs + trimMs) / 1000) * sampleRate);
      if (startSample < 0 || startSample + innerLen > samples.length) continue;

      let targetP = 0;
      let otherP = 0;
      for (let f = 0; f < freqs.length; f++) {
        const p = goertzelPower(samples, startSample, innerLen, freqs[f]!, sampleRate);
        if (f === tone.symbol) targetP = p;
        else otherP += p;
      }
      const meanOther = otherP / Math.max(1, freqs.length - 1);
      contrastSum += targetP - meanOther;
    }
    return contrastSum;
  };

  let bestCoarseLag = 0;
  let bestCoarseScore = -Infinity;
  for (let lag = 0; lag <= maxSearchMs; lag += 5) {
    const score = evalLag(lag);
    if (score > bestCoarseScore) {
      bestCoarseScore = score;
      bestCoarseLag = lag;
    }
  }

  if (bestCoarseScore <= 1e-12) return 0;

  // Leading-edge onset refinement with a 16ms window centered at `tone.start_ms + t`
  const onsetWinMs = 16;
  const onsetWinSamples = Math.max(16, Math.round((onsetWinMs / 1000) * sampleRate));
  const halfWinSamples = Math.floor(onsetWinSamples / 2);

  const onsetPowerAt = (tMs: number): number => {
    let sum = 0;
    for (const tone of code.tones) {
      const centerSample = Math.round(((tone.start_ms + tMs) / 1000) * sampleRate);
      const startSample = centerSample - halfWinSamples;
      if (startSample < 0 || startSample + onsetWinSamples > samples.length) continue;
      sum += goertzelPower(samples, startSample, onsetWinSamples, tone.freq_hz, sampleRate);
    }
    return sum;
  };

  // Measure direct-tone plateau power near the matched-filter peak
  const plateauCenterMs = bestCoarseLag + Math.round(code.tone_ms / 2);
  let peakOnsetPower = 0;
  const scanStart = Math.max(0, bestCoarseLag - 40);
  const scanEnd = Math.min(maxSearchMs + code.tone_ms, plateauCenterMs + 15);
  const profile: { t: number; p: number }[] = [];
  for (let t = scanStart; t <= scanEnd; t += 1) {
    const p = onsetPowerAt(t);
    profile.push({ t, p });
    if (p > peakOnsetPower) peakOnsetPower = p;
  }

  if (peakOnsetPower <= 1e-12) return bestCoarseLag;

  // First crossing of 25% of peak power occurs at trueDelay + ACOUSTIC_RAMP_MS / 2
  const threshold = peakOnsetPower * 0.25;
  for (const pt of profile) {
    if (pt.p >= threshold) {
      return Math.max(0, Math.round(pt.t - ACOUSTIC_RAMP_MS / 2));
    }
  }

  return bestCoarseLag;
}

/**
 * Analyzes a raw mono mic recording (Float32Array) aligned to `t = 0` at recording start,
 * where `code.tones[k].start_ms` is the scheduled playback offset relative to recording start.
 *
 * Returns compact `AcousticTelemetry` safe to sign and send to `/api/captcha/verify`.
 */
export function analyzeAcousticRecording(
  code: AcousticCode,
  samples: ArrayLike<number>,
  sampleRate: number,
  options: { maxSearchDelayMs?: number } = {},
): AcousticTelemetry {
  const freqs = code.frequencies_hz;
  const maxSearchMs = options.maxSearchDelayMs ?? ACOUSTIC_MAX_DELAY_MS;
  const delayMs = estimateDelayMs(samples, sampleRate, code, maxSearchMs);

  // Measure pre-chime ambient noise floor per frequency during [50ms .. min(450ms, start_offset - 100ms)]
  const baselineStartMs = 50;
  const baselineEndMs = Math.max(baselineStartMs + 60, Math.min(450, code.start_offset_ms - 100));
  const baselineStartIdx = Math.round((baselineStartMs / 1000) * sampleRate);
  const baselineLen = Math.round(((baselineEndMs - baselineStartMs) / 1000) * sampleRate);
  const baselineNoise: number[] = freqs.map((hz) =>
    baselineStartIdx + baselineLen <= samples.length
      ? goertzelPower(samples, baselineStartIdx, baselineLen, hz, sampleRate)
      : 0,
  );

  const trimMs = ACOUSTIC_RAMP_MS;
  const innerLen = Math.round(((code.tone_ms - 2 * trimMs) / 1000) * sampleRate);
  // Post-tone echo window starts 8ms after tone end (clear of direct tone + ±2ms jitter) and spans 80ms
  const echoLeadMs = 8;
  const echoWindowMs = 80;
  const echoLen = Math.round((echoWindowMs / 1000) * sampleRate);

  const slotScores: number[][] = [];
  const symbolScores: number[] = [];
  const echoEnergies: number[] = [];
  const echoSnrs: number[] = [];

  for (const tone of code.tones) {
    const toneStartSample = Math.round(((tone.start_ms + delayMs + trimMs) / 1000) * sampleRate);
    const powers: number[] = freqs.map((hz) =>
      goertzelPower(samples, toneStartSample, innerLen, hz, sampleRate),
    );
    const totalPower = powers.reduce((acc, p) => acc + p, 0);

    const normalized =
      totalPower > 1e-12
        ? powers.map((p) => roundTo(p / totalPower, 4))
        : powers.map(() => 0);

    slotScores.push(normalized);
    symbolScores.push(normalized[tone.symbol] ?? 0);

    const directPower = powers[tone.symbol] ?? 0;
    const echoStartSample = Math.round(
      ((tone.start_ms + delayMs + tone.duration_ms + echoLeadMs) / 1000) * sampleRate,
    );
    const tailPowers: number[] = freqs.map((hz) =>
      goertzelPower(samples, echoStartSample, echoLen, hz, sampleRate),
    );
    const tailTarget = tailPowers[tone.symbol] ?? 0;

    // Noise floor estimate combines pre-chime baseline at target freq and non-target bins in the tail window
    let offBinTailSum = 0;
    for (let f = 0; f < tailPowers.length; f++) {
      if (f !== tone.symbol) offBinTailSum += tailPowers[f]!;
    }
    const offBinTailMean = offBinTailSum / Math.max(1, tailPowers.length - 1);
    const noiseFloor = Math.max(baselineNoise[tone.symbol] ?? 0, offBinTailMean, 1e-12);

    const excessTail = Math.max(0, tailTarget - noiseFloor);
    const echoRatio = directPower > 1e-12 ? excessTail / directPower : 0;
    const echoSnr = tailTarget / noiseFloor;

    echoEnergies.push(echoRatio);
    echoSnrs.push(echoSnr);
  }

  const meanEchoEnergy =
    echoEnergies.length > 0
      ? echoEnergies.reduce((a, b) => a + b, 0) / echoEnergies.length
      : 0;
  const meanEchoSnr =
    echoSnrs.length > 0 ? echoSnrs.reduce((a, b) => a + b, 0) / echoSnrs.length : 0;

  return {
    slot_scores: slotScores,
    symbol_scores: symbolScores,
    delay_ms: Math.round(delayMs),
    echo_energy: roundTo(meanEchoEnergy, 5),
    echo_snr: roundTo(meanEchoSnr, 3),
    sample_rate: Math.round(sampleRate),
  };
}

/** Type guard for untrusted `extensions.acoustic` telemetry. */
export function isAcousticTelemetry(value: unknown): value is AcousticTelemetry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.slot_scores) || v.slot_scores.length !== ACOUSTIC_SYMBOL_COUNT) return false;
  if (!Array.isArray(v.symbol_scores) || v.symbol_scores.length !== ACOUSTIC_SYMBOL_COUNT) {
    return false;
  }

  for (const row of v.slot_scores) {
    if (!Array.isArray(row) || row.length !== ACOUSTIC_FREQUENCIES_HZ.length) return false;
    for (const val of row) {
      if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1.0001) return false;
    }
  }
  for (const val of v.symbol_scores) {
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1.0001) return false;
  }

  return (
    typeof v.delay_ms === "number" &&
    Number.isFinite(v.delay_ms) &&
    v.delay_ms >= 0 &&
    v.delay_ms <= 5000 &&
    typeof v.echo_energy === "number" &&
    Number.isFinite(v.echo_energy) &&
    v.echo_energy >= 0 &&
    v.echo_energy <= 10 &&
    typeof v.echo_snr === "number" &&
    Number.isFinite(v.echo_snr) &&
    v.echo_snr >= 0 &&
    typeof v.sample_rate === "number" &&
    Number.isFinite(v.sample_rate) &&
    v.sample_rate >= 8000 &&
    v.sample_rate <= 192000
  );
}

/**
 * Pure server-side verifier for `extensions.acoustic` against `challenge_seed`.
 * Derives expected symbols from `seed` and recomputes matched symbols, mean dominance score,
 * delay bounds, and room echo energy from raw `slot_scores` — never trusts client verdicts.
 */
export function verifyAcousticTelemetry(
  seed: string,
  payload: unknown,
  options: AcousticScoreOptions = {},
): AcousticVerifyResult {
  if (!isAcousticTelemetry(payload)) {
    return {
      ok: false,
      reason: "Invalid acoustic telemetry",
      matched_symbols: 0,
      total_symbols: ACOUSTIC_SYMBOL_COUNT,
      mean_score: 0,
      delay_ms: 0,
      echo_energy: 0,
      echo_snr: 0,
    };
  }

  const code = acousticCodeFromSeed(seed);
  const minMatched = options.minMatchedSymbols ?? ACOUSTIC_MIN_MATCHED_SYMBOLS;
  const minMeanScore = options.minMeanScore ?? ACOUSTIC_MIN_MEAN_SCORE;
  const minDelayMs = options.minDelayMs ?? ACOUSTIC_MIN_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? ACOUSTIC_MAX_DELAY_MS;
  const minEchoEnergy = options.minEchoEnergy ?? ACOUSTIC_MIN_ECHO_ENERGY;
  const maxEchoEnergy = options.maxEchoEnergy ?? ACOUSTIC_MAX_ECHO_ENERGY;
  const minEchoSnr = options.minEchoSnr ?? ACOUSTIC_MIN_ECHO_SNR;

  let matched = 0;
  let scoreSum = 0;

  for (let i = 0; i < code.symbols.length; i++) {
    const expectedSym = code.symbols[i]!;
    const row = payload.slot_scores[i]!;
    const expectedScore = row[expectedSym] ?? 0;
    scoreSum += expectedScore;

    let bestSym = -1;
    let bestVal = 0;
    for (let f = 0; f < row.length; f++) {
      if (row[f]! > bestVal) {
        bestVal = row[f]!;
        bestSym = f;
      }
    }
    if (bestSym === expectedSym && expectedScore >= 0.35) {
      matched += 1;
    }
  }

  const meanScore = roundTo(scoreSum / code.symbols.length, 4);
  const base = {
    matched_symbols: matched,
    total_symbols: code.symbols.length,
    mean_score: meanScore,
    delay_ms: payload.delay_ms,
    echo_energy: payload.echo_energy,
    echo_snr: payload.echo_snr,
  };

  if (matched < minMatched || meanScore < minMeanScore) {
    return {
      ...base,
      ok: false,
      reason: `Acoustic chime code mismatch (${matched}/${code.symbols.length}, mean ${meanScore})`,
    };
  }

  if (payload.delay_ms < minDelayMs) {
    return {
      ...base,
      ok: false,
      reason: `Acoustic delay too short (${payload.delay_ms}ms < ${minDelayMs}ms — loopback suspected)`,
    };
  }

  if (payload.delay_ms > maxDelayMs) {
    return {
      ...base,
      ok: false,
      reason: `Acoustic delay too long (${payload.delay_ms}ms > ${maxDelayMs}ms)`,
    };
  }

  if (payload.echo_energy < minEchoEnergy || payload.echo_snr < minEchoSnr) {
    return {
      ...base,
      ok: false,
      reason: `No room echo detected (echo=${payload.echo_energy}, snr=${payload.echo_snr})`,
    };
  }

  if (payload.echo_energy > maxEchoEnergy) {
    return {
      ...base,
      ok: false,
      reason: `Acoustic tail unusually high (echo=${payload.echo_energy} > ${maxEchoEnergy})`,
    };
  }

  return { ...base, ok: true };
}
