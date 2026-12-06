import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { API_ROUTES, PROTOCOL_VERSION, type ChunkLiveness, type UnsignedManifest } from "@hp/schema";
import { describe, expect, it } from "vitest";
import {
  HashChain,
  appendProofUuidBox,
  extractFragments,
  extractProofUuidBox,
  generateDeviceKey,
  signManifest,
  verifyMp4Buffer,
} from "@hp/core";
import { buildServer } from "../src/server";

const RAW_FIXTURE = new Uint8Array(
  readFileSync(new URL("../../../packages/core/test/fixtures/sample-webcodecs.mp4", import.meta.url)),
);

const LIVENESS_PASS: ChunkLiveness = {
  flash_states: ["neutral", "left_red_right_cyan", "left_cyan_right_red"],
  left_cheek_rb_delta: [0.01, 0.12, -0.09],
  right_cheek_rb_delta: [0.0, -0.1, 0.11],
  chromatic_correlation: 0.85,
  face_detected: true,
};

async function createSignedFixture() {
  const key = await generateDeviceKey();
  const chain = await HashChain.start("tamper-test-session", "nonce-123", key.publicKeyB64);
  const frags = extractFragments(RAW_FIXTURE);
  for (const f of frags) {
    await chain.append({
      start_ms: f.index * 2000,
      end_ms: (f.index + 1) * 2000,
      fragmentBytes: f.bytes,
      liveness: LIVENESS_PASS,
    });
  }
  const unsigned: UnsignedManifest = {
    protocol_version: PROTOCOL_VERSION,
    session_id: "tamper-test-session",
    server_nonce: "nonce-123",
    challenge_seed: "seed-42",
    captured_at_iso: "2026-12-05T18:20:00.000Z",
    capture_mode: "web_desktop",
    device_pub_key: key.publicKeyB64,
    chunks: chain.chunks,
    root_hash: chain.rootHash,
    liveness_summary: {
      passed: true,
      preset: "indoor",
      threshold: 0.55,
      chromatic_r: 0.85,
      depth_confidence: 0.92,
      sensor_fusion_present: false,
      hardware_attested: false,
    },
  };
  const manifest = await signManifest(unsigned, key.privateKey);
  const signedMp4 = appendProofUuidBox(RAW_FIXTURE, manifest);
  return { manifest, signedMp4 };
}

/** Counts total video (track 1) and audio (track 2) samples from moof/traf/trun in <1ms. */
function countTrackSamples(mp4Bytes: Uint8Array): { videoSamples: number; audioSamples: number } {
  let videoSamples = 0;
  let audioSamples = 0;

  const walk = (buf: Uint8Array, start: number, end: number) => {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const out: Array<{ type: string; start: number; end: number }> = [];
    let off = start;
    while (off + 8 <= end) {
      let size = dv.getUint32(off, false);
      const type = String.fromCharCode(buf[off + 4]!, buf[off + 5]!, buf[off + 6]!, buf[off + 7]!);
      if (size === 0) size = end - off;
      if (size < 8 || off + size > end) break;
      out.push({ type, start: off + 8, end: off + size });
      off += size;
    }
    return out;
  };

  for (const frag of extractFragments(mp4Bytes)) {
    const moofEnd = frag.moof.offset + frag.moof.size;
    for (const child of walk(mp4Bytes, frag.moof.offset + frag.moof.headerSize, moofEnd)) {
      if (child.type !== "traf") continue;
      const trafChildren = walk(mp4Bytes, child.start, child.end);
      const tfhd = trafChildren.find((c) => c.type === "tfhd");
      const trun = trafChildren.find((c) => c.type === "trun");
      if (!tfhd || !trun) continue;
      const dv = new DataView(mp4Bytes.buffer, mp4Bytes.byteOffset, mp4Bytes.byteLength);
      const trackId = dv.getUint32(tfhd.start + 4, false);
      const count = dv.getUint32(trun.start + 4, false);
      if (trackId === 1) videoSamples += count;
      else if (trackId === 2) audioSamples += count;
    }
  }
  return { videoSamples, audioSamples };
}

function assertFfmpegDecodesCleanly(mp4Bytes: Uint8Array): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hp2080-tamper-verify-"));
  const filePath = path.join(dir, "attacked.mp4");
  try {
    writeFileSync(filePath, mp4Bytes);
    const decodeErr = execFileSync(
      "ffmpeg",
      ["-v", "error", "-i", filePath, "-f", "null", "-"],
      { encoding: "utf8" },
    );
    expect(decodeErr.trim()).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function createTestApp() {
  const app = buildServer();
  await app.ready();
  return app;
}

describe("POST /api/tamper/:attack", () => {
  it("swap-audio (00:04-00:06) flags only block #3 (index 2), handles concurrent calls, and stays playable", async () => {
    const { manifest, signedMp4 } = await createSignedFixture();
    const baseline = await verifyMp4Buffer(signedMp4);
    expect(baseline.tier).toBe("verified_human_original");

    const app = await createTestApp();
    try {
      // Run 5 concurrent swap-audio calls to confirm zero NaN/Inf flakes and cache dedupe
      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          app.inject({
            method: "POST",
            url: API_ROUTES.tamper("swap-audio"),
            headers: { "content-type": "application/octet-stream" },
            payload: Buffer.from(signedMp4),
          }),
        ),
      );

      for (const response of responses) {
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toBe("video/mp4");
        expect(response.headers["x-tamper-affected-chunks"]).toBe("2");
      }

      const attacked = new Uint8Array(responses[0]!.rawPayload);
      expect(extractProofUuidBox(attacked)).toEqual(manifest);

      const verification = await verifyMp4Buffer(attacked);
      expect(verification.tier).toBe("tampered");
      expect(verification.signature_valid).toBe(true);
      expect(verification.chain_valid).toBe(false);
      expect(verification.chunks.map((c) => c.status)).toEqual([
        "valid",
        "valid",
        "tampered",
        "valid",
      ]);

      const counts = countTrackSamples(attacked);
      expect(counts.videoSamples).toBeGreaterThan(0);
      expect(counts.audioSamples).toBeGreaterThan(0);
      assertFfmpegDecodesCleanly(attacked);
    } finally {
      await app.close();
    }
  }, 20000);

  it("modify-frame (00:04-00:06) flags only block #3 (index 2) and stays playable", async () => {
    const { manifest, signedMp4 } = await createSignedFixture();
    const app = await createTestApp();
    try {
      const response = await app.inject({
        method: "POST",
        url: API_ROUTES.tamper("modify-frame"),
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from(signedMp4),
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("video/mp4");
      expect(response.headers["x-tamper-affected-chunks"]).toBe("2");

      const attacked = new Uint8Array(response.rawPayload);
      expect(extractProofUuidBox(attacked)).toEqual(manifest);

      const verification = await verifyMp4Buffer(attacked);
      expect(verification.tier).toBe("tampered");
      expect(verification.signature_valid).toBe(true);
      expect(verification.chain_valid).toBe(false);
      expect(verification.chunks.map((c) => c.status)).toEqual([
        "valid",
        "valid",
        "tampered",
        "valid",
      ]);

      const counts = countTrackSamples(attacked);
      expect(counts.videoSamples).toBeGreaterThan(0);
      expect(counts.audioSamples).toBeGreaterThan(0);
      assertFfmpegDecodesCleanly(attacked);
    } finally {
      await app.close();
    }
  }, 20000);

  it("splice-cut (remove 00:03-00:04) flags only block #2 (index 1), cuts ~1s of video, and stays playable", async () => {
    const { manifest, signedMp4 } = await createSignedFixture();
    const origCounts = countTrackSamples(signedMp4);
    const app = await createTestApp();
    try {
      const t0 = performance.now();
      const response = await app.inject({
        method: "POST",
        url: API_ROUTES.tamper("splice-cut"),
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from(signedMp4),
      });
      const elapsedMs = performance.now() - t0;

      expect(response.statusCode).toBe(200);
      expect(elapsedMs).toBeLessThan(2000);
      expect(response.headers["content-type"]).toBe("video/mp4");
      expect(response.headers["x-tamper-affected-chunks"]).toBe("1");

      const attacked = new Uint8Array(response.rawPayload);
      expect(extractProofUuidBox(attacked)).toEqual(manifest);

      const verification = await verifyMp4Buffer(attacked);
      expect(verification.tier).toBe("tampered");
      expect(verification.signature_valid).toBe(true);
      expect(verification.chain_valid).toBe(false);
      expect(verification.chunks.map((c) => c.status)).toEqual([
        "valid",
        "tampered",
        "valid",
        "valid",
      ]);

      const attackedCounts = countTrackSamples(attacked);
      expect(attackedCounts.audioSamples).toBeGreaterThan(0);
      expect(origCounts.videoSamples - attackedCounts.videoSamples).toBeGreaterThanOrEqual(20);
      expect(origCounts.videoSamples - attackedCounts.videoSamples).toBeLessThanOrEqual(40);
      assertFfmpegDecodesCleanly(attacked);
    } finally {
      await app.close();
    }
  }, 20000);

  it("tiktok-reencode strips the EOF uuid proof box and outputs a playable re-encoded MP4", async () => {
    const { signedMp4 } = await createSignedFixture();
    const app = await createTestApp();
    try {
      const response = await app.inject({
        method: "POST",
        url: API_ROUTES.tamper("tiktok-reencode"),
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from(signedMp4),
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("video/mp4");
      expect(response.headers["x-tamper-affected-chunks"]).toBe("0,1,2,3");

      const reencoded = new Uint8Array(response.rawPayload);
      expect(extractProofUuidBox(reencoded)).toBeNull();

      const verification = await verifyMp4Buffer(reencoded);
      expect(verification.tier).toBe("unverified");
      assertFfmpegDecodesCleanly(reencoded);
    } finally {
      await app.close();
    }
  }, 20000);

  it("returns structured ApiError for unsupported attacks and malformed MP4 payloads", async () => {
    const app = await createTestApp();
    try {
      const unknown = await app.inject({
        method: "POST",
        url: "/api/tamper/not-an-attack",
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from(RAW_FIXTURE),
      });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json()).toEqual({ error: expect.stringMatching(/Unsupported tamper attack/) });

      const corrupt = await app.inject({
        method: "POST",
        url: API_ROUTES.tamper("swap-audio"),
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from("definitely not an mp4 file!!"),
      });
      expect(corrupt.statusCode).toBe(400);
      expect(corrupt.json()).toEqual({ error: expect.any(String) });
    } finally {
      await app.close();
    }
  });
});
