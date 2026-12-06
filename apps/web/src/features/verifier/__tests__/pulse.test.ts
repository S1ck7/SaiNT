// the pulse is background evidence. It must NEVER change a verdict, whatever it says.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ChunkLiveness, type UnsignedManifest } from "@hp/schema";
import { HashChain, appendProofUuidBox, extractFragments, generateDeviceKey, generatePqKey, signManifest, verifyMp4Buffer } from "@hp/core";
import type { PulseResult } from "@hp/liveness";
import { verdictFromReport } from "../../check/verdict";
import { PulsePanel, pulseFromManifest, pulseLabel } from "../PulsePanel";
import { verifyVideoBuffer } from "../verifyPipeline";

const RAW = new Uint8Array(readFileSync(resolve(import.meta.dirname, "../../../../../../packages/core/test/fixtures/sample-webcodecs.mp4")));

const PULSE_YES: PulseResult = { method: "POS", bpm: 72, snr: 5.8, detected: true, duration_ms: 8000, waveform: [0, 1, 0, -1, 0] };
const PULSE_NO: PulseResult = { method: "POS", bpm: 51, snr: -4.2, detected: false, duration_ms: 8000, waveform: [0.2, -0.3, 0.1] };

async function signedFile(live: boolean, pulse: unknown) {
  const liveness: ChunkLiveness = live
    ? { flash_states: ["left_red_right_cyan", "left_cyan_right_red", "left_red_right_cyan"], left_cheek_rb_delta: [0.02, -0.02, 0.02], right_cheek_rb_delta: [-0.02, 0.02, -0.02], chromatic_correlation: 0.9, face_detected: true }
    : { flash_states: ["left_red_right_cyan", "left_cyan_right_red", "left_red_right_cyan"], left_cheek_rb_delta: [0, 0, 0], right_cheek_rb_delta: [0, 0, 0], chromatic_correlation: 0.9, face_detected: true };
  const key = await generateDeviceKey();
  const chain = await HashChain.start("sess-pulse", "nonce", key.publicKeyB64);
  for (const f of extractFragments(RAW)) {
    await chain.append({ start_ms: f.index * 2000, end_ms: f.index * 2000 + 2000, fragmentBytes: f.bytes, liveness });
  }
  const unsigned: UnsignedManifest = {
    protocol_version: PROTOCOL_VERSION,
    session_id: "sess-pulse",
    server_nonce: "nonce",
    challenge_seed: "seed",
    captured_at_iso: "2026-12-05T23:00:00.000Z",
    capture_mode: "web_desktop",
    device_pub_key: key.publicKeyB64,
    chunks: chain.chunks,
    root_hash: chain.rootHash,
    liveness_summary: { passed: live, preset: "indoor", threshold: 0.55, chromatic_r: 0.9, depth_confidence: 0.9, sensor_fusion_present: false, hardware_attested: false },
    extensions: pulse === undefined ? { liveness_source: "live" } : { liveness_source: "live", pulse },
  };
  const manifest = await signManifest(unsigned, key.privateKey, generatePqKey());
  return appendProofUuidBox(RAW, manifest);
}

const strip = (v: Awaited<ReturnType<typeof verifyMp4Buffer>>) => ({
  tier: v.tier,
  signature_valid: v.signature_valid,
  chain_valid: v.chain_valid,
  liveness_passed: v.liveness_passed,
  reasons: v.reasons,
  chunks: v.chunks.map((c) => c.status),
});

describe("pulse never changes a verdict (D-022)", () => {
  for (const live of [true, false]) {
    it(`liveness ${live ? "passing" : "failing"}: pulse detected / not detected / absent / junk -> identical result`, async () => {
      const results = [];
      for (const pulse of [undefined, PULSE_YES, PULSE_NO, { bpm: "garbage" }]) {
        const file = await signedFile(live, pulse);
        const core = strip(await verifyMp4Buffer(file));
        const report = await verifyVideoBuffer(file, { offlineOnly: true });
        results.push({ core, check: verdictFromReport(report).title, tier: report.verification.tier });
      }
      for (const r of results.slice(1)) expect(r).toEqual(results[0]);
      expect(results[0]!.core.liveness_passed).toBe(live);
    });
  }
});

describe("PulsePanel (dev verifier only)", () => {
  it("labels and renders", () => {
    expect(pulseLabel(PULSE_YES)).toBe("Pulse 72 bpm");
    expect(pulseLabel(PULSE_NO)).toBe("No pulse detected");
    expect(pulseLabel(null)).toBe("No pulse data in this file");
    expect(pulseFromManifest({ extensions: { pulse: { bpm: "x" } } })).toBeNull();
    const html = renderToStaticMarkup(createElement(PulsePanel, { manifest: { extensions: { pulse: PULSE_YES } } as never }));
    expect(html).toContain("Pulse 72 bpm");
    expect(html).toContain("<path");
  });
});
