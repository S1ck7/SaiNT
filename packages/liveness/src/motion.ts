// Gyroscope <-> face-movement tilt check. Pure, DOM-free: the browser builds the telemetry,
// the server recomputes the score from it and never trusts a client verdict.
//
// Physics: when the phone rotates at angular rate w, the face's image in the front camera moves
// at a velocity proportional to w (small angles). So the face-centre VELOCITY must correlate with the
// gyroscope RATE, with a short camera lag. Axis pairing and sign depend on screen orientation and
// camera mirroring, so both pairings and both signs are accepted; what a virtual camera or an
// emulator cannot fake is the timing of real motion matching the picture.
//
//   rate_beta  ~ rotation about the device x axis (tilt forward/back) -> face moves vertically (portrait)
//   rate_gamma ~ rotation about the device y axis (turn left/right)   -> face moves horizontally (portrait)

export const MOTION_TELEMETRY_VERSION = 1 as const;
export const MOTION_WINDOW_MS = 3000;
export const MOTION_BIN_MS = 100;

export type MotionSensorStatus = "ok" | "unavailable" | "denied";

/** Sent as signed `extensions.motion` in captcha verify. ~1 KB. */
export interface MotionTelemetry {
  v: typeof MOTION_TELEMETRY_VERSION;
  sensor: MotionSensorStatus;
  bin_ms: number;
  rate_beta: number[]; // deg/s, mean per bin
  rate_gamma: number[]; // deg/s, mean per bin
  face_x: (number | null)[]; // face centre, normalised raw camera frame [0..1]; null = no face in that bin
  face_y: (number | null)[];
}

export interface RotationSample {
  t: number; // ms since the tilt window started
  beta: number; // deg/s
  gamma: number; // deg/s
}

export interface FacePositionSample {
  t: number; // ms since the tilt window started
  x: number;
  y: number;
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

/** Downsample raw sensor + face samples into fixed bins (browser side). */
export function buildMotionTelemetry(
  rotation: readonly RotationSample[],
  face: readonly FacePositionSample[],
  opts: { sensor: MotionSensorStatus; durationMs?: number; binMs?: number },
): MotionTelemetry {
  const binMs = opts.binMs ?? MOTION_BIN_MS;
  const n = Math.max(1, Math.ceil((opts.durationMs ?? MOTION_WINDOW_MS) / binMs));
  const acc = Array.from({ length: n }, () => ({ b: 0, g: 0, nr: 0, x: 0, y: 0, nf: 0 }));
  const bin = (t: number) => (t < 0 ? -1 : Math.min(n - 1, Math.floor(t / binMs)));
  for (const s of rotation) {
    const i = bin(s.t);
    if (i < 0 || !Number.isFinite(s.beta) || !Number.isFinite(s.gamma)) continue;
    acc[i]!.b += s.beta;
    acc[i]!.g += s.gamma;
    acc[i]!.nr++;
  }
  for (const s of face) {
    const i = bin(s.t);
    if (i < 0 || !Number.isFinite(s.x) || !Number.isFinite(s.y)) continue;
    acc[i]!.x += s.x;
    acc[i]!.y += s.y;
    acc[i]!.nf++;
  }
  return {
    v: MOTION_TELEMETRY_VERSION,
    sensor: opts.sensor,
    bin_ms: binMs,
    rate_beta: acc.map((a) => (a.nr ? round(a.b / a.nr, 2) : 0)),
    rate_gamma: acc.map((a) => (a.nr ? round(a.g / a.nr, 2) : 0)),
    face_x: acc.map((a) => (a.nf ? round(a.x / a.nf, 4) : null)),
    face_y: acc.map((a) => (a.nf ? round(a.y / a.nf, 4) : null)),
  };
}

/** Strict shape check for untrusted input (server). */
export function isMotionTelemetry(value: unknown): value is MotionTelemetry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  const keys = Object.keys(m).sort().join(",");
  if (keys !== "bin_ms,face_x,face_y,rate_beta,rate_gamma,sensor,v") return false;
  if (m.v !== MOTION_TELEMETRY_VERSION) return false;
  if (m.sensor !== "ok" && m.sensor !== "unavailable" && m.sensor !== "denied") return false;
  if (typeof m.bin_ms !== "number" || !Number.isInteger(m.bin_ms) || m.bin_ms < 20 || m.bin_ms > 500) return false;
  const arrays = [m.rate_beta, m.rate_gamma, m.face_x, m.face_y];
  if (!arrays.every(Array.isArray)) return false;
  const n = (m.rate_beta as unknown[]).length;
  if (n < 1 || n > 200 || !arrays.every((a) => (a as unknown[]).length === n)) return false;
  const rate = (v: unknown) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 5000;
  const pos = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= -0.5 && v <= 1.5);
  return (
    (m.rate_beta as unknown[]).every(rate) &&
    (m.rate_gamma as unknown[]).every(rate) &&
    (m.face_x as unknown[]).every(pos) &&
    (m.face_y as unknown[]).every(pos)
  );
}

export type MotionVerdict =
  | "ok"
  | "no_sensor" // no gyroscope / permission denied: ignored by policy (D-023)
  | "no_face" // face not visible for most of the window
  | "no_motion" // neither phone nor face moved
  | "motion_without_face" // phone moved, picture didn't: virtual camera / replay
  | "face_without_motion" // picture moved, phone didn't: emulator / video
  | "uncorrelated"; // both moved, but not together

export interface MotionScore {
  /** false when the sensor was missing/denied: the check must be ignored. */
  considered: boolean;
  passed: boolean;
  verdict: MotionVerdict;
  r: number; // best |correlation| of face velocity vs rotation rate, 0..1
  lag_ms: number;
  gyro_rms: number; // deg/s
  face_range: number; // normalised frame units
  coverage: number; // fraction of bins with a face
}

export interface ScoreMotionOptions {
  threshold?: number; // default 0.5 (natural phone tilts with camera jitter/latency; still rejects uncorrelated motion)
  minGyroRms?: number; // deg/s, default 8 (hand tremor while "still" is ~1-3)
  minFaceRange?: number; // default 0.02 of the frame (accepts natural quick/small tilts while rejecting static faces)
  minCoverage?: number; // default 0.6
  maxLagMs?: number; // camera latency search, default 500 (phone camera + MediaPipe pipeline latency)
}

function pearson(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i]!;
    my += ys[i]!;
  }
  mx /= n;
  my /= n;
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  if (vx <= 1e-12 || vy <= 1e-12) return 0;
  return cov / Math.sqrt(vx * vy);
}

function variance(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const m = xs.reduce((s, v) => s + v, 0) / xs.length;
  return xs.reduce((s, v) => s + (v - m) ** 2, 0) / xs.length;
}

/** Linear interpolation over null gaps, holding the edges. */
function fillGaps(xs: readonly (number | null)[]): number[] | null {
  const known = xs.map((v, i) => (v === null ? -1 : i)).filter((i) => i >= 0);
  if (known.length === 0) return null;
  return xs.map((v, i) => {
    if (v !== null) return v;
    const prev = [...known].reverse().find((k) => k < i);
    const next = known.find((k) => k > i);
    if (prev === undefined) return xs[next!]!;
    if (next === undefined) return xs[prev]!;
    const a = xs[prev]!;
    const b = xs[next]!;
    return a + ((b - a) * (i - prev)) / (next - prev);
  });
}

const velocity = (p: readonly number[]) => p.slice(1, -1).map((_, i) => (p[i + 2]! - p[i]!) / 2);

export function scoreMotion(t: MotionTelemetry, opts: ScoreMotionOptions = {}): MotionScore {
  const threshold = opts.threshold ?? 0.5;
  const n = t.rate_beta.length;
  const coverage = n ? t.face_x.filter((v, i) => v !== null && t.face_y[i] !== null).length / n : 0;
  const gyro_rms = n ? Math.sqrt(t.rate_beta.reduce((s, b, i) => s + b * b + t.rate_gamma[i]! ** 2, 0) / n) : 0;
  const base = { r: 0, lag_ms: 0, gyro_rms: round(gyro_rms, 2), face_range: 0, coverage: round(coverage, 3) };

  if (t.sensor !== "ok") return { ...base, considered: false, passed: false, verdict: "no_sensor" };
  const fx = fillGaps(t.face_x);
  const fy = fillGaps(t.face_y);
  if (!fx || !fy || coverage < (opts.minCoverage ?? 0.6) || n < 6) {
    return { ...base, considered: true, passed: false, verdict: "no_face" };
  }

  const range = (a: number[]) => Math.max(...a) - Math.min(...a);
  const face_range = round(Math.max(range(fx), range(fy)), 4);
  const phoneMoved = gyro_rms >= (opts.minGyroRms ?? 8);
  const faceMoved = face_range >= (opts.minFaceRange ?? 0.02);
  const scored = { ...base, face_range, considered: true };
  if (!phoneMoved && !faceMoved) return { ...scored, passed: false, verdict: "no_motion" };
  if (phoneMoved && !faceMoved) return { ...scored, passed: false, verdict: "motion_without_face" };
  if (!phoneMoved && faceMoved) return { ...scored, passed: false, verdict: "face_without_motion" };

  // Face velocity at bin i (1..n-2) vs rotation rate at bin i - lag (face lags the gyroscope).
  const vx = velocity(fx);
  const vy = velocity(fy);
  const beta = t.rate_beta.slice(1, -1);
  const gamma = t.rate_gamma.slice(1, -1);
  const maxLag = Math.min(Math.floor((opts.maxLagMs ?? 500) / t.bin_ms), Math.max(0, vx.length - 6));
  let best = 0;
  let bestLag = 0;
  for (let lag = 0; lag <= maxLag; lag++) {
    const fvx = vx.slice(lag);
    const fvy = vy.slice(lag);
    const b = beta.slice(0, beta.length - lag);
    const g = gamma.slice(0, gamma.length - lag);
    const wb = variance(b);
    const wg = variance(g);
    if (wb + wg <= 0) continue;
    // portrait: x<->gamma, y<->beta; landscape: swapped. Weight each axis by how much it actually rotated.
    const portrait = (wg * Math.abs(pearson(fvx, g)) + wb * Math.abs(pearson(fvy, b))) / (wb + wg);
    const landscape = (wb * Math.abs(pearson(fvx, b)) + wg * Math.abs(pearson(fvy, g))) / (wb + wg);
    const r = Math.max(portrait, landscape);
    if (r > best) {
      best = r;
      bestLag = lag;
    }
  }
  const r = round(best, 3);
  const passed = r >= threshold;
  return { ...scored, r, lag_ms: bestLag * t.bin_ms, passed, verdict: passed ? "ok" : "uncorrelated" };
}

/** rollout flag. Unknown / unset -> "advisory". */
export type CheckMode = "off" | "advisory" | "enforce";
export function parseCheckMode(value: string | undefined): CheckMode {
  const v = (value ?? "").trim().toLowerCase();
  return v === "off" || v === "enforce" ? v : "advisory";
}
