// browser side of the tilt check: DeviceMotion recording + face position, nothing shown to the user.
import {
  MOTION_WINDOW_MS,
  buildMotionTelemetry,
  scoreMotion,
  type CheekFrameResult,
  type FacePositionSample,
  type MotionScore,
  type MotionSensorStatus,
  type MotionTelemetry,
  type RotationSample,
  type ScoreMotionOptions,
} from "@hp/liveness";

/**
 * On-phone tilt step gate (the server re-scores with scoreMotion's defaults, advisory):
 * rejects hand tremor (~1-3 deg/s) while accepting natural quick or gentle tilts.
 */
export const TILT_STRICT_SCORE: ScoreMotionOptions = { minGyroRms: 10 };
/** Short confirmation hold (~3.3-3.8 s total with the 3 s window) so a natural tilt passes cleanly. */
export const TILT_PASS_HOLD_MS = 300;

export type MotionPermission = "granted" | "denied" | "not_needed";

interface DeviceMotionEventWithPermission {
  requestPermission?: () => Promise<"granted" | "denied">;
}

/** Phones/tablets with a motion sensor API. Desktop (fine pointer) keeps the original flow. */
export function isMobileMotionDevice(win: (Window & typeof globalThis) | undefined = globalThis.window): boolean {
  if (!win || typeof win.DeviceMotionEvent === "undefined") return false;
  const coarse = typeof win.matchMedia === "function" && win.matchMedia("(pointer: coarse)").matches;
  return coarse && (win.navigator?.maxTouchPoints ?? 0) > 0;
}

let pendingPermission: Promise<MotionPermission> | null = null;

/**
 * iOS only grants motion access from inside a user gesture. Call this synchronously in the
 * "I'm human" click handler; the modal picks the answer up later with takeMotionPermission().
 */
export function primeMotionPermission(): void {
  if (!isMobileMotionDevice()) {
    pendingPermission = null;
    return;
  }
  const ctor = globalThis.DeviceMotionEvent as unknown as DeviceMotionEventWithPermission;
  if (typeof ctor.requestPermission !== "function") {
    pendingPermission = Promise.resolve("not_needed");
    return;
  }
  // Only an explicit "denied" counts as denied. A rejection (no gesture, unsupported) just means
  // "unknown": we listen anyway and sensorStatus() decides from whether events arrive.
  pendingPermission = ctor.requestPermission().then(
    (r) => (r === "granted" ? "granted" : "denied"),
    () => "not_needed" as const,
  );
}

export function takeMotionPermission(): Promise<MotionPermission> | null {
  const p = pendingPermission;
  pendingPermission = null;
  return p;
}

/** Records gyroscope rotation rates relative to a start time chosen later (the tilt window). */
export class MotionRecorder {
  private samples: { at: number; beta: number; gamma: number }[] = [];
  private events = 0;
  private listening = false;
  private readonly onMotion = (e: DeviceMotionEvent) => {
    const r = e.rotationRate;
    if (!r || r.beta == null || r.gamma == null) return;
    this.events++;
    this.samples.push({ at: performance.now(), beta: r.beta, gamma: r.gamma });
  };

  start(): void {
    if (this.listening || typeof window === "undefined") return;
    window.addEventListener("devicemotion", this.onMotion);
    this.listening = true;
  }

  stop(): void {
    if (!this.listening) return;
    window.removeEventListener("devicemotion", this.onMotion);
    this.listening = false;
  }

  get receivedEvents(): boolean {
    return this.events > 0;
  }

  /** Rotation samples since `fromMs` (performance.now clock), re-based to t = 0. */
  since(fromMs: number): RotationSample[] {
    return this.samples.filter((s) => s.at >= fromMs).map((s) => ({ t: s.at - fromMs, beta: s.beta, gamma: s.gamma }));
  }
}

export function sensorStatus(permission: MotionPermission | null, recorder: MotionRecorder): MotionSensorStatus {
  if (permission === "denied") return "denied";
  return recorder.receivedEvents ? "ok" : "unavailable";
}

/** Face centre (raw, unmirrored camera frame) from the cheek tracker; null when no face. */
export function faceCenter(frame: CheekFrameResult | null): { x: number; y: number } | null {
  if (!frame?.faceDetected) return null;
  const pts = [...(frame.leftPolyNorm ?? []), ...(frame.rightPolyNorm ?? [])];
  if (pts.length === 0) return null;
  let x = 0;
  let y = 0;
  for (const p of pts) {
    x += p.x;
    y += p.y;
  }
  return { x: x / pts.length, y: y / pts.length };
}

/**
 * tilt step: telemetry for the trailing MOTION_WINDOW_MS ending at `endT` (all times relative to
 * the attempt start), in exactly the format the server re-scores. Used both to pass early (client runs
 * the same pure `scoreMotion`) and as the window that is finally sent.
 */
export function tiltWindowTelemetry(
  rotation: readonly RotationSample[],
  face: readonly FacePositionSample[],
  endT: number,
  sensor: MotionSensorStatus,
): MotionTelemetry {
  const from = endT - MOTION_WINDOW_MS;
  const slice = <T extends { t: number }>(xs: readonly T[]) => xs.filter((s) => s.t >= from && s.t < endT).map((s) => ({ ...s, t: s.t - from }));
  return buildMotionTelemetry(slice(rotation), slice(face), { sensor, durationMs: MOTION_WINDOW_MS });
}

/** Keeps the best-scoring window of an attempt ("the window that passed, or the best one"). */
export class BestTiltWindow {
  telemetry: MotionTelemetry | null = null;
  private bestR = -1;
  private bestPassed = false;

  offer(telemetry: MotionTelemetry, opts?: ScoreMotionOptions): MotionScore {
    const score = scoreMotion(telemetry, opts);
    if (this.telemetry === null || (score.passed && !this.bestPassed) || (score.passed === this.bestPassed && score.r > this.bestR)) {
      this.telemetry = telemetry;
      this.bestR = score.r;
      this.bestPassed = score.passed;
    }
    return score;
  }
}
