// Webcam pulse (rPPG) as background evidence. Pure, DOM-free.
//
//   skin RGB per frame (forehead + cheeks) --uniform resample 30 Hz--> regress out the known flash
//   schedule (+ linear drift) per channel --> POS (Wang et al. 2017, "Algorithmic principles of
//   remote PPG") --> spectrum over 0.7-2.5 Hz (42-150 bpm) --> peak = BPM, SNR in dB, detected flag.
//
// It NEVER changes a verdict or the CAPTCHA: the result only goes into manifest.extensions.pulse
// and the /dev verifier.

import type { FlashPolarity } from "@hp/schema";
import type { CheekFrameResult } from "./cheekTracker";

export interface PulseSample {
  t: number; // ms (any origin, increasing)
  r: number;
  g: number;
  b: number;
  /** Flash state at this frame, used to regress the flash out of the colour signal. */
  polarity?: FlashPolarity;
}

/** Stored in the signed manifest as `extensions.pulse`. */
export interface PulseResult {
  method: "POS";
  bpm: number | null; // null when nothing usable was measured
  snr: number; // dB, peak (+ first harmonic) band vs the rest of 0.7-4 Hz
  detected: boolean;
  duration_ms: number;
  /** Band-passed pulse signal for display, normalised to [-1, 1], ~10 points per second. */
  waveform: number[];
}

export interface EstimatePulseOptions {
  fs?: number; // resample rate, default 30 Hz
  minHz?: number; // default 0.7
  maxHz?: number; // default 2.5
  minSnrDb?: number; // detection threshold, default 1.5 dB
  minDurationMs?: number; // default 5000
  waveformPoints?: number; // default 10 per second
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

function polaritySignal(p: FlashPolarity | undefined): number {
  return p === "left_red_right_cyan" ? 1 : p === "left_cyan_right_red" ? -1 : 0;
}

/** Linear-interpolated uniform resample of each channel (+ the flash regressors, nearest). */
function resample(samples: readonly PulseSample[], fs: number) {
  const t0 = samples[0]!.t;
  const n = Math.floor(((samples[samples.length - 1]!.t - t0) / 1000) * fs) + 1;
  const ch = { r: new Float64Array(n), g: new Float64Array(n), b: new Float64Array(n), s: new Float64Array(n), a: new Float64Array(n) };
  let j = 0;
  for (let i = 0; i < n; i++) {
    const t = t0 + (i * 1000) / fs;
    while (j < samples.length - 2 && samples[j + 1]!.t < t) j++;
    const p = samples[j]!;
    const q = samples[Math.min(j + 1, samples.length - 1)]!;
    const w = q.t > p.t ? Math.min(1, Math.max(0, (t - p.t) / (q.t - p.t))) : 0;
    ch.r[i] = p.r + (q.r - p.r) * w;
    ch.g[i] = p.g + (q.g - p.g) * w;
    ch.b[i] = p.b + (q.b - p.b) * w;
    const near = w < 0.5 ? p : q;
    ch.s[i] = polaritySignal(near.polarity);
    ch.a[i] = Math.abs(ch.s[i]!);
  }
  return { n, ...ch };
}

/** Least-squares residual of y on the given regressors (small normal equations, Gaussian elimination). */
function regressOut(y: Float64Array, regs: Float64Array[]): Float64Array {
  const k = regs.length;
  const A = Array.from({ length: k }, () => new Float64Array(k + 1));
  for (let a = 0; a < k; a++) {
    for (let b = 0; b < k; b++) {
      let s = 0;
      for (let i = 0; i < y.length; i++) s += regs[a]![i]! * regs[b]![i]!;
      A[a]![b] = s;
    }
    let s = 0;
    for (let i = 0; i < y.length; i++) s += regs[a]![i]! * y[i]!;
    A[a]![k] = s;
  }
  // Gaussian elimination with partial pivoting; skip (near-)singular columns (e.g. no flash at all).
  const beta = new Float64Array(k);
  const used: boolean[] = new Array(k).fill(false);
  for (let col = 0; col < k; col++) {
    let piv = col;
    for (let r = col + 1; r < k; r++) if (Math.abs(A[r]![col]!) > Math.abs(A[piv]![col]!)) piv = r;
    if (Math.abs(A[piv]![col]!) < 1e-9) continue;
    [A[col], A[piv]] = [A[piv]!, A[col]!];
    used[col] = true;
    for (let r = 0; r < k; r++) {
      if (r === col) continue;
      const f = A[r]![col]! / A[col]![col]!;
      for (let c = col; c <= k; c++) A[r]![c]! -= f * A[col]![c]!;
    }
  }
  for (let col = 0; col < k; col++) if (used[col]) beta[col] = A[col]![k]! / A[col]![col]!;
  const out = new Float64Array(y.length);
  for (let i = 0; i < y.length; i++) {
    let fit = 0;
    for (let a = 0; a < k; a++) fit += beta[a]! * regs[a]![i]!;
    out[i] = y[i]! - fit;
  }
  return out;
}

function std(x: ArrayLike<number>, from = 0, to = x.length): number {
  let m = 0;
  for (let i = from; i < to; i++) m += x[i]!;
  m /= to - from;
  let v = 0;
  for (let i = from; i < to; i++) v += (x[i]! - m) ** 2;
  return Math.sqrt(v / (to - from));
}

/** POS with 1.6 s sliding windows and overlap-add. Input channels are already mean-normalised. */
function pos(r: Float64Array, g: Float64Array, b: Float64Array, fs: number): Float64Array {
  const n = r.length;
  const l = Math.min(n, Math.round(1.6 * fs));
  const h = new Float64Array(n);
  for (let start = 0; start + l <= n; start++) {
    const s1 = new Float64Array(l);
    const s2 = new Float64Array(l);
    for (let i = 0; i < l; i++) {
      // temporal normalisation within the window (C / mean(C)) on top of the global one
      s1[i] = g[start + i]! - b[start + i]!;
      s2[i] = g[start + i]! + b[start + i]! - 2 * r[start + i]!;
    }
    const alpha = std(s2) > 1e-12 ? std(s1) / std(s2) : 0;
    let mean = 0;
    for (let i = 0; i < l; i++) mean += s1[i]! + alpha * s2[i]!;
    mean /= l;
    for (let i = 0; i < l; i++) h[start + i]! += s1[i]! + alpha * s2[i]! - mean;
  }
  return h;
}

/** Power at frequency f (Hz) via direct DFT with a Hann window. */
function power(x: Float64Array, fs: number, f: number): number {
  let re = 0;
  let im = 0;
  const n = x.length;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    const ph = (2 * Math.PI * f * i) / fs;
    re += w * x[i]! * Math.cos(ph);
    im -= w * x[i]! * Math.sin(ph);
  }
  return re * re + im * im;
}

/** Keep only 0.7-2.5 Hz for display by summing the DFT components in band (n is small). */
function bandpassForDisplay(x: Float64Array, fs: number, lo: number, hi: number, points: number): number[] {
  const n = x.length;
  const df = fs / n;
  const out = new Float64Array(n);
  for (let k = Math.ceil(lo / df); k <= Math.floor(hi / df); k++) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      const ph = (2 * Math.PI * k * i) / n;
      re += x[i]! * Math.cos(ph);
      im -= x[i]! * Math.sin(ph);
    }
    for (let i = 0; i < n; i++) {
      const ph = (2 * Math.PI * k * i) / n;
      out[i]! += (2 / n) * (re * Math.cos(ph) - im * Math.sin(ph));
    }
  }
  const wave: number[] = [];
  for (let p = 0; p < points; p++) {
    const i0 = Math.floor((p * n) / points);
    const i1 = Math.max(i0 + 1, Math.floor(((p + 1) * n) / points));
    let s = 0;
    for (let i = i0; i < i1; i++) s += out[i]!;
    wave.push(s / (i1 - i0));
  }
  const peak = Math.max(1e-12, ...wave.map(Math.abs));
  return wave.map((v) => round(v / peak, 2));
}

export function estimatePulse(samples: readonly PulseSample[], opts: EstimatePulseOptions = {}): PulseResult {
  const fs = opts.fs ?? 30;
  const minHz = opts.minHz ?? 0.7;
  const maxHz = opts.maxHz ?? 2.5;
  const valid = samples
    .filter((s) => [s.t, s.r, s.g, s.b].every(Number.isFinite) && s.r + s.g + s.b > 0)
    .slice()
    .sort((a, b) => a.t - b.t);
  const duration_ms = valid.length > 1 ? Math.round(valid[valid.length - 1]!.t - valid[0]!.t) : 0;
  const none: PulseResult = { method: "POS", bpm: null, snr: 0, detected: false, duration_ms, waveform: [] };
  if (valid.length < 20 || duration_ms < (opts.minDurationMs ?? 5000)) return none;

  const x = resample(valid, fs);
  const n = x.n;
  const ones = new Float64Array(n).fill(1);
  const trend = Float64Array.from({ length: n }, (_, i) => i / n - 0.5);
  // Flash regressors: polarity (+/-1), active vs neutral, and each one lagged ~100 ms (camera latency).
  const lag = Math.round(0.1 * fs);
  const shift = (a: Float64Array) => Float64Array.from({ length: n }, (_, i) => a[Math.max(0, i - lag)]!);
  const regs = [ones, trend, x.s, x.a, shift(x.s), shift(x.a)];

  const norm = (c: Float64Array) => {
    let m = 0;
    for (const v of c) m += v;
    m /= n;
    return m > 0 ? Float64Array.from(c, (v) => v / m - 1) : new Float64Array(n);
  };
  const r = regressOut(norm(x.r), regs);
  const g = regressOut(norm(x.g), regs);
  const b = regressOut(norm(x.b), regs);
  const h = pos(r, g, b, fs);

  // Spectrum: 0.01 Hz steps over 0.7-4 Hz (the 2.5-4 Hz part only counts as noise / first harmonic).
  const step = 0.01;
  const freqs: number[] = [];
  const pw: number[] = [];
  for (let f = minHz; f <= 4 + 1e-9; f += step) {
    freqs.push(f);
    pw.push(power(h, fs, f));
  }
  let peak = -1;
  for (let i = 0; i < freqs.length; i++) {
    if (freqs[i]! > maxHz + 1e-9) break;
    if (peak < 0 || pw[i]! > pw[peak]!) peak = i;
  }
  const f0 = freqs[peak]!;
  const halfWidth = 0.12; // ~ frequency resolution of an 8 s window
  let signal = 0;
  let noise = 0;
  for (let i = 0; i < freqs.length; i++) {
    const f = freqs[i]!;
    if (Math.abs(f - f0) <= halfWidth || Math.abs(f - 2 * f0) <= halfWidth) signal += pw[i]!;
    else noise += pw[i]!;
  }
  const snr = noise > 0 ? 10 * Math.log10(signal / noise) : 0;
  const detected = snr >= (opts.minSnrDb ?? 1.5);
  const points = Math.max(8, Math.round((duration_ms / 1000) * (opts.waveformPoints ?? 10)));
  return {
    method: "POS",
    bpm: Math.round(f0 * 60),
    snr: round(snr, 2),
    detected,
    duration_ms,
    waveform: bandpassForDisplay(h, fs, minHz, maxHz, points),
  };
}

/** One pulse sample from a tracker frame: forehead + both cheeks, weighted by pixel count. */
export function pulseSampleFromFrame(
  t: number,
  frame: Pick<CheekFrameResult, "faceDetected" | "leftRgb" | "rightRgb" | "foreheadRgb"> | null,
  polarity?: FlashPolarity,
): PulseSample | null {
  if (!frame?.faceDetected) return null;
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (const s of [frame.foreheadRgb, frame.leftRgb, frame.rightRgb]) {
    if (!s || s.count <= 0) continue;
    r += s.r * s.count;
    g += s.g * s.count;
    b += s.b * s.count;
    n += s.count;
  }
  return n > 0 ? { t, r: r / n, g: g / n, b: b / n, polarity } : null;
}

/** Shape check for `extensions.pulse` read back from a (possibly hostile) file. */
export function isPulseResult(v: unknown): v is PulseResult {
  if (typeof v !== "object" || v === null) return false;
  const p = v as Record<string, unknown>;
  return (
    p.method === "POS" &&
    (p.bpm === null || (typeof p.bpm === "number" && Number.isFinite(p.bpm) && p.bpm >= 0 && p.bpm < 400)) &&
    typeof p.snr === "number" &&
    Number.isFinite(p.snr) &&
    typeof p.detected === "boolean" &&
    typeof p.duration_ms === "number" &&
    Array.isArray(p.waveform) &&
    p.waveform.length <= 2000 &&
    p.waveform.every((x) => typeof x === "number" && Number.isFinite(x))
  );
}
