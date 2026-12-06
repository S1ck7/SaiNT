import { describe, expect, it } from "vitest";
import {
  FLASH_CALIBRATION_MS,
  FLASH_STEP_MS,
  GATE_CAPTURE_MS,
  LIVENESS_THRESHOLDS,
  WITNESS_FLASH_MS,
} from "@hp/schema";
import {
  DEFAULT_MIN_DELTA_D,
  FLASH_PALETTES,
  FlashController,
  IDLE_PANEL_COLOR,
  PhotometricScorer,
  computeChromaticity,
  createPrng,
  flashScheduleFromSeed,
  getPanelColors,
  getPolarityAt,
  pearsonCorrelation,
  pointInPolygon,
  polarityToSignal,
  samplePolygonRgb,
  scorePhotometricLiveness,
  witnessFlashSchedule,
  type LivenessSample,
} from "../index";

describe("@hp/liveness schedule & colours", () => {
  it("generates deterministic schedules for witness (60s) and gate durations", () => {
    for (const seed of ["hp2080-seed-01", "a1b2c3d4e5f6", "", "stage-demo-2080"]) {
      const gateA = flashScheduleFromSeed(seed, GATE_CAPTURE_MS);
      const gateB = flashScheduleFromSeed(seed, GATE_CAPTURE_MS);
      expect(gateA).toEqual(gateB);
      expect(gateA.at(-1)!.start_ms + gateA.at(-1)!.duration_ms).toBe(GATE_CAPTURE_MS);

      const witnessA = flashScheduleFromSeed(seed, 60_000);
      const witnessB = flashScheduleFromSeed(seed, 60_000);
      expect(witnessA).toEqual(witnessB);
      expect(witnessA.at(-1)!.start_ms + witnessA.at(-1)!.duration_ms).toBeGreaterThanOrEqual(60_000);
    }
  });

  it("enforces calibration step, 600ms step timing, and max streak of 2", () => {
    const s1 = flashScheduleFromSeed("demo-seed-42", 8200);
    const s2 = flashScheduleFromSeed("demo-seed-42", 8200);
    const s3 = flashScheduleFromSeed("other-seed-99", 8200);

    expect(s1).toEqual(s2);
    expect(s1).not.toEqual(s3);

    expect(s1[0]).toEqual({
      polarity: "neutral",
      start_ms: 0,
      duration_ms: FLASH_CALIBRATION_MS,
    });

    let prev: string | null = null;
    let streak = 0;
    for (let i = 1; i < s1.length; i++) {
      expect(s1[i].duration_ms).toBe(FLASH_STEP_MS);
      expect(["left_red_right_cyan", "left_cyan_right_red"]).toContain(s1[i].polarity);
      if (s1[i].polarity === prev) {
        streak += 1;
        expect(streak).toBeLessThanOrEqual(2);
      } else {
        prev = s1[i].polarity;
        streak = 1;
      }
    }
  });

  it("maps polarity to signal and D-011 panel colours cleanly", () => {
    expect(polarityToSignal("neutral")).toBe(0);
    expect(polarityToSignal("left_red_right_cyan")).toBe(1);
    expect(polarityToSignal("left_cyan_right_red")).toBe(-1);

    expect(getPanelColors(null)).toEqual({ left: IDLE_PANEL_COLOR, right: IDLE_PANEL_COLOR });
    expect(getPanelColors("left_red_right_cyan", "max_flux")).toEqual({
      left: FLASH_PALETTES.max_flux.red,
      right: FLASH_PALETTES.max_flux.cyan,
    });
    expect(getPanelColors("left_cyan_right_red", "iso_exact")).toEqual({
      left: FLASH_PALETTES.iso_exact.cyan,
      right: FLASH_PALETTES.iso_exact.red,
    });
  });

  it("FlashController updates attached panels and finishes cleanly", () => {
    const leftEl = { style: { backgroundColor: "" } };
    const rightEl = { style: { backgroundColor: "" } };
    const seen: Array<string | null> = [];

    const schedule = flashScheduleFromSeed("ctrl-test", GATE_CAPTURE_MS);
    const ctrl = new FlashController({
      schedule,
      palette: "max_flux",
      leftElement: leftEl,
      rightElement: rightEl,
      onPolarityChange: (pol) => seen.push(pol),
    });

    expect(ctrl.getDurationMs()).toBe(GATE_CAPTURE_MS);
    const t0 = ctrl.start(1000);
    expect(t0.polarity).toBe("neutral");
    expect(leftEl.style.backgroundColor).toBe(FLASH_PALETTES.max_flux.neutral);

    const t1 = ctrl.update(1000 + FLASH_CALIBRATION_MS + 10);
    expect(t1.polarity).toBe(schedule[1].polarity);
    expect(t1.finished).toBe(false);

    ctrl.setPalette("iso_exact");
    expect(ctrl.getPalette()).toBe("iso_exact");

    const tEnd = ctrl.update(1000 + GATE_CAPTURE_MS + 50);
    expect(tEnd.finished).toBe(true);

    ctrl.stop();
    expect(ctrl.isRunning()).toBe(false);
    expect(leftEl.style.backgroundColor).toBe(IDLE_PANEL_COLOR);
    expect(seen[seen.length - 1]).toBeNull();
  });
});

describe("witnessFlashSchedule (/record: fully neutral per D-036)", () => {
  it("keeps the full witness schedule neutral on the standard step grid (D-036)", () => {
    const s = witnessFlashSchedule("rec-seed", 120_000);
    expect(s.length).toBeGreaterThan(100);
    expect(s.every((x) => x.polarity === "neutral")).toBe(true);
    expect(s.at(-1)!.start_ms + s.at(-1)!.duration_ms).toBeGreaterThanOrEqual(120_000);
    expect(witnessFlashSchedule("rec-seed", 30_000)).toEqual(witnessFlashSchedule("rec-seed", 60_000));

    // Explicit activeMs option on flashScheduleFromSeed still works when active flashes are requested.
    const timed = flashScheduleFromSeed("rec-seed", 12_000, { activeMs: WITNESS_FLASH_MS });
    const active = timed.filter((x) => x.polarity !== "neutral");
    expect(active.length).toBeGreaterThanOrEqual(5);
    expect(Math.max(...active.map((x) => x.start_ms))).toBeLessThan(WITNESS_FLASH_MS);
  });
});

describe("@hp/liveness PhotometricScorer", () => {
  it("recovers camera lag and passes on a synthetic 3D real face", () => {
    const schedule = flashScheduleFromSeed("real-face-test", 8200);
    const trueLagMs = 160;
    const rng = createPrng("noise-real-1");
    const scorer = new PhotometricScorer(schedule, { preset: "indoor" });

    for (let tMs = 0; tMs < 8200; tMs += 40) {
      const sig = polarityToSignal(getPolarityAt(schedule, tMs - trueLagMs));
      const cL = 0.25 + 0.032 * sig + (rng() - 0.5) * 0.01;
      const cR = 0.24 - 0.03 * sig + (rng() - 0.5) * 0.01;
      scorer.addSample({ tMs, cL, cR, d: cL - cR, faceDetected: true });
    }

    // Streaming live chunk scoring
    const chunk1 = scorer.scoreChunk(2000, 4000);
    expect(chunk1.face_detected).toBe(true);
    expect(chunk1.flash_states.length).toBeGreaterThan(0);
    expect(chunk1.left_cheek_rb_delta.length).toBe(chunk1.flash_states.length);
    expect(chunk1.chromatic_correlation).toBeGreaterThan(0.8);

    // Finalized summary & diagnostics
    const detail = scorer.finalize({ hardwareAttested: false });
    expect(detail.passed).toBe(true);
    expect(detail.summary.passed).toBe(true);
    expect(detail.summary.preset).toBe("indoor");
    expect(detail.summary.threshold).toBe(LIVENESS_THRESHOLDS.indoor);
    expect(detail.r).toBeGreaterThan(0.9);
    expect(detail.rLeft).toBeGreaterThan(0.85);
    expect(detail.rRight).toBeGreaterThan(0.85);
    expect(Math.abs(detail.bestLagMs - trueLagMs)).toBeLessThanOrEqual(20);
    expect(detail.perChunk.length).toBe(5);
  });

  it("rejects flat emissive screen spoof (uncorrelated noise + drift)", () => {
    const schedule = flashScheduleFromSeed("spoof-screen", 8200);
    const rng = createPrng("screen-noise-42");
    const samples: LivenessSample[] = [];

    for (let tMs = 0; tMs < 8200; tMs += 40) {
      const contentDrift = 0.02 * Math.sin(tMs / 700);
      const cL = 0.2 + contentDrift + (rng() - 0.5) * 0.015;
      const cR = 0.19 + contentDrift + (rng() - 0.5) * 0.015;
      samples.push({ tMs, cL, cR, d: cL - cR, faceDetected: true });
    }

    const detail = scorePhotometricLiveness(samples, schedule, { preset: "indoor" });
    expect(detail.passed).toBe(false);
    expect(detail.summary.passed).toBe(false);
    expect(detail.r).toBeLessThan(0.35);
  });

  it("rejects inverted-polarity spoof (uses signed r only)", () => {
    const schedule = flashScheduleFromSeed("inverted-sign", 8200);
    const samples: LivenessSample[] = [];

    for (let tMs = 0; tMs < 8200; tMs += 40) {
      const sig = polarityToSignal(getPolarityAt(schedule, tMs - 100));
      const cL = 0.25 - 0.04 * sig;
      const cR = 0.25 + 0.04 * sig;
      samples.push({ tMs, cL, cR, d: cL - cR, faceDetected: true });
    }

    const detail = scorePhotometricLiveness(samples, schedule, { preset: "indoor" });
    expect(detail.passed).toBe(false);
    expect(detail.r).toBeLessThan(0.2);
  });

  it("enforces D-011 minDeltaD=0.003 (dim real face passes, micro-glare fails)", () => {
    expect(DEFAULT_MIN_DELTA_D).toBe(0.003);
    const schedule = flashScheduleFromSeed("amp-floor-d011", 8200);
    const dimReal: LivenessSample[] = [];
    const tinyGlare: LivenessSample[] = [];

    for (let tMs = 0; tMs < 8200; tMs += 40) {
      const sig = polarityToSignal(getPolarityAt(schedule, tMs - 150));
      dimReal.push({
        tMs,
        cL: 0.25 + 0.00125 * sig,
        cR: 0.25 - 0.00125 * sig,
        d: 0.0025 * sig,
        faceDetected: true,
      });
      tinyGlare.push({
        tMs,
        cL: 0.25 + 0.00045 * sig,
        cR: 0.25 - 0.00045 * sig,
        d: 0.0009 * sig,
        faceDetected: true,
      });
    }

    const realDetail = scorePhotometricLiveness(dimReal, schedule, { preset: "indoor" });
    const glareDetail = scorePhotometricLiveness(tinyGlare, schedule, { preset: "indoor" });

    expect(realDetail.passed).toBe(true);
    expect(realDetail.amplitudeOk).toBe(true);
    expect(glareDetail.passed).toBe(false);
    expect(glareDetail.amplitudeOk).toBe(false);
  });

  it("produces gate-mode wholeWindow ChunkLiveness matching the full GATE_CAPTURE_MS schedule", () => {
    const schedule = flashScheduleFromSeed("gate-demo-seed", GATE_CAPTURE_MS);
    const scorer = new PhotometricScorer(schedule, { preset: "indoor" });

    for (let tMs = 0; tMs < GATE_CAPTURE_MS; tMs += 40) {
      const sig = polarityToSignal(getPolarityAt(schedule, tMs - 140));
      const cL = 0.22 + 0.025 * sig;
      const cR = 0.21 - 0.025 * sig;
      scorer.addSample({ tMs, cL, cR, d: cL - cR, faceDetected: true });
    }

    const { wholeWindow, summary } = scorer.finalize();
    expect(summary.passed).toBe(true);
    expect(wholeWindow.face_detected).toBe(true);
    expect(wholeWindow.flash_states).toEqual(schedule.map((s) => s.polarity));
    expect(wholeWindow.chromatic_correlation).toBe(summary.chromatic_r);
    expect(wholeWindow.left_cheek_rb_delta.length).toBe(schedule.length);
    expect(wholeWindow.right_cheek_rb_delta.length).toBe(schedule.length);
    for (const v of [...wholeWindow.left_cheek_rb_delta, ...wholeWindow.right_cheek_rb_delta]) {
      expect(v).toBeGreaterThanOrEqual(-1);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  it("handles empty/no-face samples and polygon pixel sampling edge cases", () => {
    const schedule = flashScheduleFromSeed("empty-test", GATE_CAPTURE_MS);
    const empty = scorePhotometricLiveness([], schedule);
    expect(empty.passed).toBe(false);
    expect(empty.r).toBe(0);
    expect(empty.wholeWindow.face_detected).toBe(false);

    expect(computeChromaticity(0, 0)).toBe(0);
    expect(computeChromaticity(255, 0)).toBeGreaterThan(0.99);
    expect(computeChromaticity(0, 255)).toBeLessThan(-0.99);
    expect(pearsonCorrelation([1, 1, 1, 1], [1, 2, 3, 4])).toBe(0);
    expect(pearsonCorrelation([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1, 9);

    // 4x4 synthetic red RGBA buffer
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      rgba[i * 4] = 200;
      rgba[i * 4 + 1] = 40;
      rgba[i * 4 + 2] = 20;
      rgba[i * 4 + 3] = 255;
    }
    const square = [
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 4, y: 4 },
      { x: 0, y: 4 },
    ];
    expect(pointInPolygon(2, 2, square)).toBe(true);
    expect(pointInPolygon(10, 10, square)).toBe(false);
    const rgb = samplePolygonRgb(rgba, 4, 4, square, 1);
    expect(rgb.r).toBe(200);
    expect(rgb.g).toBe(40);
    expect(rgb.b).toBe(20);
    expect(rgb.count).toBe(16);
  });
});
