import { describe, expect, it } from "vitest";
import {
  buildMotionTelemetry,
  isMotionTelemetry,
  parseCheckMode,
  scoreMotion,
  type FacePositionSample,
  type RotationSample,
} from "./motion";

// Deterministic pseudo-random noise.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32 - 0.5;
  };
}

/**
 * Synthetic 3 s tilt: gyroscope at 60 Hz, face tracked at 30 fps.
 * rate(t) = amp * sin(2*pi*t/period) deg/s; face position = integral of rate * gain (+ lag, noise).
 */
function tilt(opts: {
  amp?: number; // deg/s on the moved axis
  periodMs?: number; // tilt cycle period in ms (default 1500 ms ≈ 0.67 Hz)
  axis?: "beta" | "gamma";
  faceGain?: number; // frame units per degree (0 = face doesn't follow)
  faceAxis?: "x" | "y";
  sign?: 1 | -1;
  lagMs?: number;
  facePeriodMs?: number; // face motion with its OWN rhythm (uncorrelated case)
  faceAmp?: number;
  noise?: number;
  seed?: number;
  faceDropEvery?: number; // drop face frames
}) {
  const {
    amp = 30,
    periodMs = 1500,
    axis = "beta",
    faceGain = 0.008,
    faceAxis = axis === "beta" ? "y" : "x",
    sign = 1,
    lagMs = 100,
    noise = 0.002,
  } = opts;
  const rand = rng(opts.seed ?? 7);
  const period = periodMs;
  const rot: RotationSample[] = [];
  for (let t = 0; t < 3000; t += 1000 / 60) {
    const w = amp * Math.sin((2 * Math.PI * t) / period);
    rot.push({ t, beta: (axis === "beta" ? w : 0) + rand() * 2, gamma: (axis === "gamma" ? w : 0) + rand() * 2 });
  }
  // angle(t) = integral of rate = amp*period/(2*pi) * (1 - cos(2*pi*t/period))   [degrees]
  const angle = (t: number) => ((amp * period) / (2 * Math.PI * 1000)) * (1 - Math.cos((2 * Math.PI * t) / period));
  const face: FacePositionSample[] = [];
  let k = 0;
  for (let t = 0; t < 3000; t += 1000 / 30) {
    k++;
    if (opts.faceDropEvery && k % opts.faceDropEvery === 0) continue;
    const own = opts.facePeriodMs ? (opts.faceAmp ?? 0.08) * Math.sin((2 * Math.PI * t) / opts.facePeriodMs + 1) : 0;
    const d = sign * faceGain * angle(Math.max(0, t - lagMs)) + own;
    face.push({
      t,
      x: 0.5 + (faceAxis === "x" ? d : 0) + rand() * noise,
      y: 0.45 + (faceAxis === "y" ? d : 0) + rand() * noise,
    });
  }
  return { rot, face };
}

const telemetry = (s: ReturnType<typeof tilt>, sensor: "ok" | "unavailable" | "denied" = "ok") =>
  buildMotionTelemetry(s.rot, s.face, { sensor });

describe("buildMotionTelemetry", () => {
  it("downsamples to 30 bins of 100 ms with rounded values and passes its own validator", () => {
    const m = telemetry(tilt({}));
    expect(m.rate_beta).toHaveLength(30);
    expect(m.face_y).toHaveLength(30);
    expect(isMotionTelemetry(m)).toBe(true);
    expect(JSON.stringify(m).length).toBeLessThan(1500);
    const sparse = buildMotionTelemetry([], [{ t: 50, x: 0.5, y: 0.5 }], { sensor: "ok" });
    expect(sparse.face_x[0]).toBe(0.5);
    expect(sparse.face_x[1]).toBeNull();
  });

  it("validator rejects junk and extra fields", () => {
    const m = telemetry(tilt({}));
    expect(isMotionTelemetry({ ...m, extra: 1 })).toBe(false);
    expect(isMotionTelemetry({ ...m, face_x: m.face_x.slice(1) })).toBe(false);
    expect(isMotionTelemetry({ ...m, rate_beta: m.rate_beta.map(() => Number.NaN) })).toBe(false);
    expect(isMotionTelemetry({ ...m, sensor: "maybe" })).toBe(false);
    expect(isMotionTelemetry({ ...m, v: 2 })).toBe(false);
    expect(isMotionTelemetry(null)).toBe(false);
  });
});

describe("scoreMotion (D-020)", () => {
  it("real tilt (portrait, face follows the phone with camera lag) -> high correlation, passes", () => {
    const s = scoreMotion(telemetry(tilt({ axis: "beta" })));
    expect(s.verdict).toBe("ok");
    expect(s.passed).toBe(true);
    expect(s.r).toBeGreaterThan(0.85);
    expect(s.lag_ms).toBeGreaterThanOrEqual(0);
    expect(s.lag_ms).toBeLessThanOrEqual(200);
  });

  it("accepts the other axis, the opposite sign (mirroring) and landscape (swapped axes)", () => {
    expect(scoreMotion(telemetry(tilt({ axis: "gamma" }))).passed).toBe(true);
    expect(scoreMotion(telemetry(tilt({ axis: "beta", sign: -1 }))).passed).toBe(true);
    expect(scoreMotion(telemetry(tilt({ axis: "beta", faceAxis: "x" }))).passed).toBe(true);
  });

  it("accepts natural fast tilts (1.0-1.5 Hz) with realistic phone camera lag up to 450 ms (T72)", () => {
    const oneHz = scoreMotion(telemetry(tilt({ periodMs: 1000, amp: 55, axis: "gamma", lagMs: 400 })));
    expect(oneHz.verdict).toBe("ok");
    expect(oneHz.passed).toBe(true);
    expect(oneHz.r).toBeGreaterThan(0.7);
    expect(oneHz.lag_ms).toBeGreaterThanOrEqual(300);

    const fastHz = scoreMotion(telemetry(tilt({ periodMs: 667, amp: 70, axis: "gamma", lagMs: 450 })));
    expect(fastHz.verdict).toBe("ok");
    expect(fastHz.passed).toBe(true);
    expect(fastHz.r).toBeGreaterThan(0.65);
  });

  it("still accepts a very slow tilt (0.3 Hz) while rejecting a phone lying still (T72)", () => {
    const slow = scoreMotion(telemetry(tilt({ periodMs: 3333, amp: 20, axis: "gamma", lagMs: 150 })));
    expect(slow.verdict).toBe("ok");
    expect(slow.passed).toBe(true);

    // Subtle hand tremor (~2 deg/s) while holding phone still must fail
    const tremor = scoreMotion(telemetry(tilt({ periodMs: 1000, amp: 2, axis: "gamma" })));
    expect(tremor.verdict).toBe("no_motion");
    expect(tremor.passed).toBe(false);
  });

  it("survives dropped face frames", () => {
    expect(scoreMotion(telemetry(tilt({ faceDropEvery: 3 }))).passed).toBe(true);
  });

  it("phone moves but the picture doesn't (virtual camera / replayed video) -> fails", () => {
    const s = scoreMotion(telemetry(tilt({ faceGain: 0 })));
    expect(s.verdict).toBe("motion_without_face");
    expect(s.passed).toBe(false);
  });

  it("picture moves but the phone doesn't (emulator / video of a tilt) -> fails", () => {
    const s = scoreMotion(telemetry(tilt({ amp: 0, facePeriodMs: 1500 })));
    expect(s.verdict).toBe("face_without_motion");
    expect(s.passed).toBe(false);
  });

  it("both move but with different rhythms -> low correlation, fails", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const s = scoreMotion(telemetry(tilt({ faceGain: 0, facePeriodMs: 700, faceAmp: 0.06, seed })));
      expect(s.verdict).toBe("uncorrelated");
      expect(s.r).toBeLessThan(0.6);
    }
  });

  it("nothing moved -> no_motion; no face -> no_face", () => {
    expect(scoreMotion(telemetry(tilt({ amp: 0 }))).verdict).toBe("no_motion");
    const noFace = buildMotionTelemetry(tilt({}).rot, [], { sensor: "ok" });
    expect(scoreMotion(noFace).verdict).toBe("no_face");
  });

  it("missing sensor or denied permission is not considered (D-023)", () => {
    for (const sensor of ["unavailable", "denied"] as const) {
      const s = scoreMotion(telemetry(tilt({ faceGain: 0 }), sensor));
      expect(s.considered).toBe(false);
      expect(s.verdict).toBe("no_sensor");
    }
  });

  it("parseCheckMode defaults to advisory", () => {
    expect(parseCheckMode(undefined)).toBe("advisory");
    expect(parseCheckMode("ENFORCE")).toBe("enforce");
    expect(parseCheckMode("off")).toBe("off");
    expect(parseCheckMode("yes")).toBe("advisory");
  });
});
