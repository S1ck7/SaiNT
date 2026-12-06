import { describe, expect, it } from "vitest";
import { GATE_CAPTURE_MS, type ChunkLiveness } from "@hp/schema";
import { flashScheduleFromSeed, scoreLiveness, scoreManifestLiveness } from "../index";

describe("scoreLiveness (D-016 pure server/verifier recomputation)", () => {
  it("passes on opposing 3D Red/Cyan cheek deltas", () => {
    const schedule = flashScheduleFromSeed("scoring-seed-1", GATE_CAPTURE_MS);
    const states = schedule.map((s) => s.polarity);
    const left = states.map((p) =>
      p === "neutral" ? 0 : p === "left_red_right_cyan" ? 0.045 : -0.042,
    );
    const right = states.map((p) =>
      p === "neutral" ? 0 : p === "left_red_right_cyan" ? -0.038 : 0.041,
    );

    const res = scoreLiveness(states, left, right, "indoor");
    expect(res.passed).toBe(true);
    expect(res.r).toBeGreaterThan(0.95);
    expect(res.deltaD).toBeGreaterThan(0.1);
    expect(res.activeSteps).toBe(states.filter((p) => p !== "neutral").length);
  });

  it("rejects flat deltas (monitor spoof or forged client r=0.99)", () => {
    const schedule = flashScheduleFromSeed("scoring-flat", GATE_CAPTURE_MS);
    const states = schedule.map((s) => s.polarity);
    const zeros = states.map(() => 0);

    const res = scoreLiveness(states, zeros, zeros, "indoor");
    expect(res.passed).toBe(false);
    expect(res.r).toBe(0);
    expect(res.deltaD).toBe(0);
  });

  it("rejects inverted polarity and micro-glare below D-011 minDeltaD", () => {
    const states = [
      "neutral",
      "left_red_right_cyan",
      "left_cyan_right_red",
      "left_red_right_cyan",
      "left_cyan_right_red",
    ] as const;

    const inverted = scoreLiveness(
      states,
      [0, -0.05, 0.05, -0.05, 0.05],
      [0, 0.05, -0.05, 0.05, -0.05],
      "indoor",
    );
    expect(inverted.passed).toBe(false);
    expect(inverted.r).toBeLessThan(-0.9);

    // Micro-glare: perfect correlation but ΔD = 0.0016 < 0.003
    const glare = scoreLiveness(
      states,
      [0, 0.0004, -0.0004, 0.0004, -0.0004],
      [0, -0.0004, 0.0004, -0.0004, 0.0004],
      "indoor",
    );
    expect(glare.passed).toBe(false);
    expect(glare.deltaD).toBeLessThan(0.003);
  });

  it("scores multi-chunk witness manifests and requires faceDetected", () => {
    const chunkPass: { liveness: ChunkLiveness } = {
      liveness: {
        flash_states: ["neutral", "left_red_right_cyan", "left_cyan_right_red"],
        left_cheek_rb_delta: [0, 0.05, -0.05],
        right_cheek_rb_delta: [0, -0.05, 0.05],
        chromatic_correlation: 0.1, // deliberately ignored!
        face_detected: true,
      },
    };
    const ok = scoreManifestLiveness([chunkPass, chunkPass], "indoor");
    expect(ok.passed).toBe(true);
    expect(ok.r).toBeGreaterThan(0.95);

    const noFace = scoreManifestLiveness(
      [{ liveness: { ...chunkPass.liveness, face_detected: false } }],
      "indoor",
    );
    expect(noFace.passed).toBe(false);
  });
});
