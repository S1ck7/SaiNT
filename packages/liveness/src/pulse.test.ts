import { describe, expect, it } from "vitest";
import type { FlashPolarity } from "@hp/schema";
import { estimatePulse, isPulseResult, type PulseSample } from "./pulse";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32 - 0.5;
  };
}

/**
 * 8 s of skin colour at ~30 fps (with jitter):
 *  - pulse: blood-volume signature (more green than red/blue), relative amplitude `pulseAmp`
 *  - flash: square wave alternating polarity every 500 ms after a 1 s neutral lead-in, changing
 *    the overall skin colour by `flashAmp` (much bigger than the pulse), with 100 ms camera lag
 *  - noise + slow drift
 */
function synth(opts: { hz?: number; pulseAmp?: number; flashAmp?: number; noise?: number; seed?: number; seconds?: number }) {
  const { hz = 1.2, pulseAmp = 0.004, flashAmp = 0.03, noise = 0.0015, seed = 1, seconds = 8 } = opts;
  const rand = rng(seed);
  const out: PulseSample[] = [];
  const polarityAt = (t: number): FlashPolarity =>
    t < 1000 ? "neutral" : Math.floor((t - 1000) / 500) % 2 === 0 ? "left_red_right_cyan" : "left_cyan_right_red";
  for (let t = 0; t < seconds * 1000; t += 1000 / 30 + rand() * 6) {
    const pulse = pulseAmp * Math.sin(2 * Math.PI * hz * (t / 1000));
    const lit = polarityAt(t - 100); // camera sees the flash ~100 ms late
    const s = lit === "left_red_right_cyan" ? 1 : lit === "left_cyan_right_red" ? -1 : 0;
    const drift = 0.01 * (t / 8000);
    out.push({
      t,
      r: 180 * (1 + 0.33 * pulse + flashAmp * s + 0.5 * flashAmp * Math.abs(s) + drift + noise * rand()),
      g: 120 * (1 + 0.77 * pulse + 0.2 * flashAmp * Math.abs(s) + drift + noise * rand()),
      b: 100 * (1 + 0.53 * pulse - flashAmp * s + 0.5 * flashAmp * Math.abs(s) + drift + noise * rand()),
      polarity: polarityAt(t),
    });
  }
  return out;
}

describe("estimatePulse (D-022)", () => {
  it("1.2 Hz pulse under a flash-like square wave -> 72 bpm, detected", () => {
    const p = estimatePulse(synth({}));
    expect(p.bpm).toBeGreaterThanOrEqual(70);
    expect(p.bpm).toBeLessThanOrEqual(74);
    expect(p.detected).toBe(true);
    expect(p.snr).toBeGreaterThan(1.5);
    expect(p.waveform.length).toBeGreaterThan(60);
    expect(Math.max(...p.waveform.map(Math.abs))).toBe(1);
    expect(isPulseResult(p)).toBe(true);
  });

  it("tracks other heart rates (54, 90, 120 bpm)", () => {
    for (const bpm of [54, 90, 120]) {
      const p = estimatePulse(synth({ hz: bpm / 60, seed: bpm }));
      expect(Math.abs(p.bpm! - bpm)).toBeLessThanOrEqual(3);
      expect(p.detected).toBe(true);
    }
  });

  it("without the flash regression the square wave would dominate (sanity: flash is strong)", () => {
    const flashOnly = estimatePulse(synth({ pulseAmp: 0, noise: 0.0005 }));
    // No pulse present: must not report one, even though the flash is 7x stronger than a pulse.
    expect(flashOnly.detected).toBe(false);
  });

  it("noise + flash only (screen, photo, no blood flow) -> not detected", () => {
    for (const seed of [2, 3, 4, 5, 6]) {
      expect(estimatePulse(synth({ pulseAmp: 0, seed })).detected).toBe(false);
    }
  });

  it("too short or empty -> bpm null, not detected", () => {
    expect(estimatePulse([])).toMatchObject({ bpm: null, detected: false, waveform: [] });
    expect(estimatePulse(synth({ seconds: 3 }))).toMatchObject({ bpm: null, detected: false });
  });

  it("isPulseResult rejects junk", () => {
    expect(isPulseResult({ method: "POS", bpm: "72", snr: 1, detected: true, duration_ms: 1, waveform: [] })).toBe(false);
    expect(isPulseResult(null)).toBe(false);
  });
});
