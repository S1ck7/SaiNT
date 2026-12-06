// tilt step: trailing 3 s window scoring + "best window of the attempt".
import { describe, expect, it } from "vitest";
import { scoreMotion, type FacePositionSample, type RotationSample } from "@hp/liveness";
import { BestTiltWindow, tiltWindowTelemetry } from "../motionCapture";

/** 10 s attempt: phone held still until `tiltFrom`, then a real tilt (face follows ~100 ms late). */
function attempt(tiltFrom: number) {
  const rot: RotationSample[] = [];
  const face: FacePositionSample[] = [];
  const period = 1500;
  const amp = 30;
  const rate = (t: number) => (t < tiltFrom ? 0 : amp * Math.sin((2 * Math.PI * (t - tiltFrom)) / period));
  const angle = (t: number) =>
    t < tiltFrom ? 0 : ((amp * period) / (2 * Math.PI * 1000)) * (1 - Math.cos((2 * Math.PI * (t - tiltFrom)) / period));
  let k = 1;
  for (let t = 0; t < 10_000; t += 1000 / 60) {
    k = (k * 1103515245 + 12345) & 0x7fffffff;
    rot.push({ t, beta: rate(t) + ((k % 100) / 100 - 0.5), gamma: 0 });
  }
  for (let t = 0; t < 10_000; t += 1000 / 30) face.push({ t, x: 0.5, y: 0.45 + 0.008 * angle(Math.max(0, t - 100)) });
  return { rot, face };
}

describe("tilt window (D-028)", () => {
  it("still phone: no window passes; tilting from 4 s: the window ending at 7.5 s passes", () => {
    const a = attempt(4000);
    expect(scoreMotion(tiltWindowTelemetry(a.rot, a.face, 3500, "ok")).passed).toBe(false);
    const t = tiltWindowTelemetry(a.rot, a.face, 7500, "ok");
    expect(t.rate_beta).toHaveLength(30); // the same 3 s / 100 ms format the server re-scores
    expect(scoreMotion(t).passed).toBe(true);
  });

  it("BestTiltWindow keeps the passing window over later weaker ones", () => {
    const a = attempt(4000);
    const best = new BestTiltWindow();
    const scores = [3000, 5000, 7500, 9000].map((end) => best.offer(tiltWindowTelemetry(a.rot, a.face, end, "ok")));
    expect(scores.some((s) => s.passed)).toBe(true);
    expect(scoreMotion(best.telemetry!).passed).toBe(true);
  });

  it("never tilted: the best (highest r) failing window is kept, so there is always one to send", () => {
    const a = attempt(99_999);
    const best = new BestTiltWindow();
    for (const end of [3000, 6000, 9000]) best.offer(tiltWindowTelemetry(a.rot, a.face, end, "ok"));
    expect(best.telemetry).not.toBeNull();
    expect(scoreMotion(best.telemetry!).passed).toBe(false);
  });
});
