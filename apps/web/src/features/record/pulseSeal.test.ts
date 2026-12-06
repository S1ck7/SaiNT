// the pulse collected on /record ends up INSIDE the signed manifest (extensions.pulse).
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { extractFragments, readProofUuidBox, verifyMp4Buffer } from "@hp/core";
import { estimatePulse, isPulseResult, type PulseSample } from "@hp/liveness";
import { CaptureController, type CaptureState } from "../capture/captureController";

const FIXTURE = new Uint8Array(
  readFileSync(new URL("../../../../../packages/core/test/fixtures/sample-webcodecs.mp4", import.meta.url)),
);

vi.mock("../capture/media", () => ({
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

/** 8 s, 30 fps, 1.2 Hz blood-volume signal on a skin colour (no flash). */
function samples(): PulseSample[] {
  const out: PulseSample[] = [];
  for (let i = 0; i < 240; i++) {
    const t = (i * 1000) / 30;
    const p = 0.004 * Math.sin(2 * Math.PI * 1.2 * (t / 1000));
    out.push({ t, r: 180 * (1 + 0.33 * p), g: 120 * (1 + 0.77 * p), b: 100 * (1 + 0.53 * p), polarity: "neutral" });
  }
  return out;
}

describe("extraExtensions hook (D-022)", () => {
  it("seals extensions.pulse into the signed manifest; the file still verifies", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed"); // offline capture, no API needed
    });
    try {
      const collected = samples();
      let state!: CaptureState;
      const ctl = new CaptureController((s) => (state = s), {
        maxMs: 60_000,
        extraExtensions: () => ({ pulse: estimatePulse(collected) }),
      });
      await ctl.start({} as MediaStream);
      await ctl.stop();
      expect(state.phase).toBe("done");

      const proof = readProofUuidBox(state.result!.bytes);
      expect(proof.status).toBe("ok");
      const m = proof.status === "ok" ? proof.manifest : null;
      const pulse = m!.extensions!.pulse;
      expect(isPulseResult(pulse)).toBe(true);
      expect(pulse).toMatchObject({ bpm: 72, detected: true });
      expect(m!.extensions!.liveness_source).toBe("placeholder"); // the controller's own field is kept
      const v = await verifyMp4Buffer(state.result!.bytes);
      expect(v.signature_valid).toBe(true);
      expect(v.chain_valid).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
