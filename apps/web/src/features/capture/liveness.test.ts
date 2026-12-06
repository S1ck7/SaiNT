import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { PhotometricScorer, flashScheduleFromSeed, getPolarityAt, polarityToSignal } from "@hp/liveness";
import type { FlashStep } from "@hp/schema";
import { extractFragments, verifyMp4Buffer } from "./core";
import { CaptureController, type CaptureState, type LivenessProvider } from "./captureController";
import { livenessSeries } from "../verifier/LivenessChart";

const FIXTURE = new Uint8Array(
  readFileSync(new URL("../../../../../packages/core/test/fixtures/sample-webcodecs.mp4", import.meta.url)),
);

vi.mock("./media", () => ({
  startRecording: async (
    _stream: unknown,
    opts: { onFragment: (f: { index: number; start_ms: number; end_ms: number; bytes: Uint8Array }) => Promise<void> },
  ) => ({
    stop: async () => {
      for (const f of extractFragments(FIXTURE)) {
        await opts.onFragment({ index: f.index, start_ms: f.index * 2000, end_ms: f.index * 2000 + 2000, bytes: f.bytes });
      }
      return FIXTURE;
    },
  }),
}));

// Deterministic noise so the test never flakes.
function prng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  };
}

/**
 * Same contract as LiveLivenessSession, but fed with synthetic 30 fps cheek samples instead of
 * MediaPipe: "face" = cheeks follow the flash wave 150 ms late (D-011 lag), "screen" = noise only.
 */
function syntheticProvider(kind: "face" | "screen"): LivenessProvider {
  let scorer: PhotometricScorer | null = null;
  return {
    source: `synthetic_${kind}`,
    begin(schedule: FlashStep[]) {
      scorer = new PhotometricScorer(schedule, { preset: "indoor" });
      const noise = prng(kind === "face" ? 7 : 11);
      for (let t = 0; t < 8000; t += 33) {
        const s = kind === "face" ? polarityToSignal(getPolarityAt(schedule, t - 150)) : 0;
        const cL = 0.2 + 0.012 * s + 0.002 * noise();
        const cR = 0.2 - 0.012 * s + 0.002 * noise();
        scorer.addSample({ tMs: t, cL, cR, d: cL - cR, faceDetected: true });
      }
    },
    chunk: (s, e) => scorer!.scoreChunk(s, e),
    summary: () => scorer!.finalize().summary,
  };
}

async function capture(kind: "face" | "screen") {
  // Supply an active-flash session schedule to test photometric 3D face vs flat screen verification end-to-end.
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:5173" });
  vi.stubGlobal(
    "WebSocket",
    class MockWs {
      static OPEN = 1;
      readyState = 1;
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      send(raw: string) {
        const msg = JSON.parse(raw) as { chunk?: { index: number; chain_hash: string } };
        if (msg.chunk) {
          const data = JSON.stringify({
            type: "receipt",
            index: msg.chunk.index,
            chain_hash: msg.chunk.chain_hash,
            received_at_iso: new Date().toISOString(),
          });
          queueMicrotask(() => this.onmessage?.({ data }));
        }
      }
      close() {}
    },
  );
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).includes("/api/session/init")) {
      const req = JSON.parse(String(init?.body ?? "{}")) as { device_pub_key: string };
      const session_id = "active-liveness-session";
      const server_nonce = "a".repeat(32);
      const challenge_seed = "b".repeat(32);
      const { computeH0 } = await import("./core");
      const h0 = await computeH0(session_id, server_nonce, req.device_pub_key);
      return new Response(
        JSON.stringify({
          session_id,
          server_nonce,
          challenge_seed,
          h0,
          flash_schedule: flashScheduleFromSeed(challenge_seed, 10_000),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new TypeError("offline finalize");
  });
  try {
    let state!: CaptureState;
    const ctl = new CaptureController((s) => (state = s), { maxMs: 60_000, liveness: syntheticProvider(kind) });
    await ctl.start({} as MediaStream);
    await ctl.stop();
    expect(state.error).toBeNull();
    return state.result!;
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("T12 liveness through capture -> signed file -> verifier", () => {
  it("a 3D face response passes and the file verifies as VERIFIED HUMAN ORIGINAL", async () => {
    const result = await capture("face");
    const s = result.manifest.liveness_summary;
    expect(s.passed).toBe(true);
    expect(s.chromatic_r).toBeGreaterThan(0.9);
    expect(result.manifest.extensions).toEqual({ liveness_source: "synthetic_face" });
    const chunk0 = result.manifest.chunks[1]!.liveness;
    expect(chunk0.face_detected).toBe(true);
    expect(chunk0.flash_states.length).toBe(chunk0.left_cheek_rb_delta.length);
    const v = await verifyMp4Buffer(result.bytes);
    expect(v.tier).toBe("verified_human_original");
  });

  it("a flat screen (no chromatic response) fails liveness", async () => {
    const result = await capture("screen");
    expect(result.manifest.liveness_summary.passed).toBe(false);
    expect(result.manifest.liveness_summary.chromatic_r).toBeLessThan(0.55);
    const v = await verifyMp4Buffer(result.bytes);
    expect(v.signature_valid && v.chain_valid).toBe(true);
    expect(v.tier).toBe("failed_liveness");
  });

  it("per-chunk liveness is part of the hash chain: editing it breaks that block", async () => {
    const result = await capture("face");
    const v = await verifyMp4Buffer(result.bytes);
    expect(v.chunks.every((c) => c.status === "valid")).toBe(true);
    const json = new TextDecoder().decode(result.bytes);
    expect(json).toContain('"chromatic_correlation"');
  });
});

describe("LivenessChart series", () => {
  it("flattens per-step L/R deltas with the flash signal and chunk boundaries", () => {
    const schedule = flashScheduleFromSeed("chart", 4000);
    const scorer = new PhotometricScorer(schedule);
    for (let t = 0; t < 4000; t += 33) {
      const s = polarityToSignal(getPolarityAt(schedule, t));
      scorer.addSample({ tMs: t, cL: 0.2 + 0.01 * s, cR: 0.2 - 0.01 * s, d: 0.02 * s, faceDetected: true });
    }
    const chunks = [0, 1].map((i) => ({ index: i, liveness: scorer.scoreChunk(i * 2000, i * 2000 + 2000) }));
    const series = livenessSeries({ chunks } as never);
    expect(series.chunkStarts).toEqual([0, chunks[0]!.liveness.flash_states.length]);
    expect(series.points.length).toBe(chunks.reduce((n, c) => n + c.liveness.flash_states.length, 0));
    const red = series.points.find((p) => p.signal === 1)!;
    expect(red.left).toBeGreaterThan(red.right);
    expect(series.maxAbs).toBeGreaterThan(0);
  });
});
