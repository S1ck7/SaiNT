import { describe, expect, it } from "vitest";
import {
  ACOUSTIC_FREQUENCIES_HZ,
  ACOUSTIC_SYMBOL_COUNT,
  acousticCodeFromSeed,
  analyzeAcousticRecording,
  parseAcousticCheckMode,
  synthesizeAcousticChime,
  verifyAcousticTelemetry,
} from "../src/acoustic";

const SAMPLE_RATE = 48_000;

/** Realistic small-room early reflections + diffuse reverb tail (20–95 ms). */
const ROOM_ECHO_TAPS = [
  { delayMs: 22, gain: 0.22 },
  { delayMs: 39, gain: 0.16 },
  { delayMs: 61, gain: 0.11 },
  { delayMs: 84, gain: 0.07 },
] as const;

describe("acousticCodeFromSeed (D-021)", () => {
  it("is deterministic across calls, varies across seeds, and stays strictly within 2–4 kHz", () => {
    const a1 = acousticCodeFromSeed("seed-alpha-2080");
    const a2 = acousticCodeFromSeed("seed-alpha-2080");
    const b = acousticCodeFromSeed("seed-beta-2080");

    expect(a1).toEqual(a2);
    expect(a1.symbols).toHaveLength(ACOUSTIC_SYMBOL_COUNT);
    expect(a1.symbols).not.toEqual(b.symbols);

    for (const freq of ACOUSTIC_FREQUENCIES_HZ) {
      expect(freq).toBeGreaterThanOrEqual(2000);
      expect(freq).toBeLessThanOrEqual(4000);
    }

    for (let i = 0; i < a1.tones.length; i++) {
      const t = a1.tones[i]!;
      expect(t.freq_hz).toBeGreaterThanOrEqual(2000);
      expect(t.freq_hz).toBeLessThanOrEqual(4000);
      if (i > 0) {
        expect(t.symbol).not.toBe(a1.tones[i - 1]!.symbol);
        expect(t.start_ms).toBeGreaterThan(a1.tones[i - 1]!.start_ms + a1.tones[i - 1]!.duration_ms);
      }
    }
    // Finishes comfortably inside the 5s CAPTCHA flash window
    expect(a1.total_end_ms).toBeLessThan(3500);
  });

  it("parses CHECK_ACOUSTIC env flag with D-023 default advisory", () => {
    expect(parseAcousticCheckMode(undefined)).toBe("advisory");
    expect(parseAcousticCheckMode("")).toBe("advisory");
    expect(parseAcousticCheckMode("unknown")).toBe("advisory");
    expect(parseAcousticCheckMode("off")).toBe("off");
    expect(parseAcousticCheckMode("ADVISORY")).toBe("advisory");
    expect(parseAcousticCheckMode("enforce")).toBe("enforce");
  });
});

describe("analyzeAcousticRecording + verifyAcousticTelemetry (D-021)", () => {
  it("passes on a synthetic room recording with matching code, realistic delay, and echo", () => {
    const seed = "room-valid-seed-42";
    const code = acousticCodeFromSeed(seed);
    const recording = synthesizeAcousticChime(code, SAMPLE_RATE, {
      durationMs: 4200,
      gain: 0.18,
      delayMs: 47,
      echoTaps: ROOM_ECHO_TAPS,
      noiseRms: 0.002,
      noiseSeed: "room-noise-1",
    });

    const telemetry = analyzeAcousticRecording(code, recording, SAMPLE_RATE);
    expect(telemetry.delay_ms).toBeGreaterThanOrEqual(44);
    expect(telemetry.delay_ms).toBeLessThanOrEqual(50);
    expect(telemetry.echo_energy).toBeGreaterThan(0.005);
    expect(telemetry.echo_snr).toBeGreaterThan(5);

    const verdict = verifyAcousticTelemetry(seed, telemetry);
    expect(verdict.ok).toBe(true);
    expect(verdict.matched_symbols).toBe(ACOUSTIC_SYMBOL_COUNT);
    expect(verdict.mean_score).toBeGreaterThan(0.9);
  });

  it("fails when the recorded audio plays the wrong seed code", () => {
    const serverSeed = "server-expected-seed";
    const wrongSeed = "attacker-prerecorded-seed";
    const serverCode = acousticCodeFromSeed(serverSeed);
    const wrongCode = acousticCodeFromSeed(wrongSeed);

    const recording = synthesizeAcousticChime(wrongCode, SAMPLE_RATE, {
      durationMs: 4200,
      gain: 0.18,
      delayMs: 52,
      echoTaps: ROOM_ECHO_TAPS,
      noiseRms: 0.001,
    });

    // Even if analyzed against the server code or the attacker code, server verification fails
    const analyzedAgainstServer = analyzeAcousticRecording(serverCode, recording, SAMPLE_RATE);
    expect(verifyAcousticTelemetry(serverSeed, analyzedAgainstServer).ok).toBe(false);

    const analyzedAgainstWrong = analyzeAcousticRecording(wrongCode, recording, SAMPLE_RATE);
    const verdict = verifyAcousticTelemetry(serverSeed, analyzedAgainstWrong);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("mismatch");
  });

  it("fails when speaker-to-mic delay is zero (direct digital loopback)", () => {
    const seed = "zero-delay-seed";
    const code = acousticCodeFromSeed(seed);
    const recording = synthesizeAcousticChime(code, SAMPLE_RATE, {
      durationMs: 4200,
      gain: 0.18,
      delayMs: 0,
      echoTaps: ROOM_ECHO_TAPS,
      noiseRms: 0.001,
    });

    const telemetry = analyzeAcousticRecording(code, recording, SAMPLE_RATE);
    expect(telemetry.delay_ms).toBeLessThan(4);

    const verdict = verifyAcousticTelemetry(seed, telemetry);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("delay");
  });

  it("fails when there is no room echo (dry synthesized tones only)", () => {
    const seed = "no-echo-dry-seed";
    const code = acousticCodeFromSeed(seed);
    const recording = synthesizeAcousticChime(code, SAMPLE_RATE, {
      durationMs: 4200,
      gain: 0.18,
      delayMs: 55,
      echoTaps: [], // dry: zero room reflections
      noiseRms: 0.002,
      noiseSeed: "dry-noise",
    });

    const telemetry = analyzeAcousticRecording(code, recording, SAMPLE_RATE);
    expect(telemetry.delay_ms).toBeGreaterThanOrEqual(52);
    expect(telemetry.delay_ms).toBeLessThanOrEqual(58);
    expect(telemetry.echo_energy).toBeLessThan(0.00015);

    const verdict = verifyAcousticTelemetry(seed, telemetry);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("echo");
  });

  it("fails on silence / muted microphone", () => {
    const seed = "silence-seed";
    const code = acousticCodeFromSeed(seed);
    const silence = new Float32Array(SAMPLE_RATE * 4);

    const telemetry = analyzeAcousticRecording(code, silence, SAMPLE_RATE);
    const verdict = verifyAcousticTelemetry(seed, telemetry);
    expect(verdict.ok).toBe(false);
  });

  it("rejects malformed acoustic telemetry payloads", () => {
    expect(verifyAcousticTelemetry("seed", null).ok).toBe(false);
    expect(verifyAcousticTelemetry("seed", { delay_ms: 40 }).ok).toBe(false);
    expect(
      verifyAcousticTelemetry("seed", {
        slot_scores: [[1, 0, 0, 0, 0, 0]], // wrong length
        symbol_scores: [1],
        delay_ms: 40,
        echo_energy: 0.05,
        echo_snr: 4,
        sample_rate: 48000,
      }).ok,
    ).toBe(false);
  });
});
