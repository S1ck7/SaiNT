import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ChunkLiveness, type ProofManifest, type UnsignedManifest } from "@hp/schema";
import {
  HashChain,
  appendProofUuidBox,
  canonicalJSON,
  concatBytes,
  encodeProofUuidBox,
  extractFragments,
  extractProofUuidBox,
  fromBase64,
  fromHex,
  generateDeviceKey,
  sha256Hex,
  signManifest,
  stripProofUuidBox,
  toBase64,
  toHex,
  utf8,
  verifyManifestSignature,
  verifyMp4Buffer,
  walkTopLevelBoxes,
} from "../index";

const FIXTURE = new Uint8Array(readFileSync(new URL("./fixtures/sample-webcodecs.mp4", import.meta.url)));

const liveness = (r: number): ChunkLiveness => ({
  flash_states: ["neutral", "left_red_right_cyan", "left_cyan_right_red"],
  left_cheek_rb_delta: [0.01, 0.12, -0.08],
  right_cheek_rb_delta: [0.0, -0.09, 0.11],
  chromatic_correlation: r,
  face_detected: true,
});

/** Simulates T08: hash each fragment as it arrives, sign, append the uuid box. */
async function captureFixture(opts: { r?: number } = {}) {
  const key = await generateDeviceKey();
  const chain = await HashChain.start("sess-123", "nonce-abc", key.publicKeyB64);
  const frags = extractFragments(FIXTURE);
  for (const f of frags) {
    await chain.append({ start_ms: f.index * 2000, end_ms: f.index * 2000 + 2000, fragmentBytes: f.bytes, liveness: liveness(opts.r ?? 0.8) });
  }
  const unsigned: UnsignedManifest = {
    protocol_version: PROTOCOL_VERSION,
    session_id: "sess-123",
    server_nonce: "nonce-abc",
    challenge_seed: "seed-1",
    captured_at_iso: "2026-12-05T18:00:00.000Z",
    capture_mode: "web_desktop",
    device_pub_key: key.publicKeyB64,
    chunks: chain.chunks,
    root_hash: chain.rootHash,
    liveness_summary: {
      passed: (opts.r ?? 0.8) >= 0.55,
      preset: "indoor",
      threshold: 0.55,
      chromatic_r: opts.r ?? 0.8,
      depth_confidence: 0.9,
      sensor_fusion_present: false,
      hardware_attested: false,
    },
  };
  const manifest = await signManifest(unsigned, key.privateKey);
  return { manifest, file: appendProofUuidBox(FIXTURE, manifest), frags };
}

describe("bytes + canonicalJSON", () => {
  it("hex/base64 round-trip and sha256 known vector", async () => {
    const b = Uint8Array.from([0, 1, 254, 255, 16]);
    expect(fromHex(toHex(b))).toEqual(b);
    expect(fromBase64(toBase64(b))).toEqual(b);
    expect(await sha256Hex(utf8("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("sorts keys recursively, omits undefined, is stable over a JSON round-trip", () => {
    const v = { b: 1, a: { d: [1, undefined, "x"], c: undefined, e: NaN }, "é": true };
    const s = canonicalJSON(v);
    expect(s).toBe('{"a":{"d":[1,null,"x"],"e":null},"b":1,"é":true}');
    expect(canonicalJSON(JSON.parse(s))).toBe(s);
  });
});

describe("boxWalker", () => {
  it("walks the real WebCodecs fMP4 fixture: ftyp, moov, 4 moof+mdat fragments", () => {
    const { boxes, error } = walkTopLevelBoxes(FIXTURE);
    expect(error).toBeNull();
    expect(boxes.slice(0, 2).map((b) => b.type)).toEqual(["ftyp", "moov"]);
    const frags = extractFragments(FIXTURE);
    expect(frags).toHaveLength(4);
    const last = boxes[boxes.length - 1]!;
    expect(last.offset + last.size).toBe(FIXTURE.length);
    for (const f of frags) expect(String.fromCharCode(...f.bytes.subarray(4, 8))).toBe("moof");
  });

  it("handles 64-bit sizes and reports truncation without throwing", () => {
    const big = new Uint8Array(20);
    const dv = new DataView(big.buffer);
    dv.setUint32(0, 1);
    big.set(utf8("free"), 4);
    dv.setUint32(8, 0);
    dv.setUint32(12, 20);
    expect(walkTopLevelBoxes(big)).toEqual({ boxes: [{ type: "free", offset: 0, size: 20, headerSize: 16 }], error: null });
    const cut = walkTopLevelBoxes(FIXTURE.subarray(0, FIXTURE.length - 100));
    expect(cut.error).toMatch(/overruns/);
  });
});

describe("uuid box", () => {
  it("round-trips the manifest and leaves earlier bytes untouched", async () => {
    const { manifest, file } = await captureFixture();
    expect(Buffer.from(file.subarray(0, FIXTURE.length)).equals(FIXTURE)).toBe(true); // Buffer.equals: deep toEqual on 400 KB times out
    expect(file.length).toBe(FIXTURE.length + encodeProofUuidBox(manifest).length);
    expect(extractProofUuidBox(file)).toEqual(manifest);
    expect(Buffer.from(stripProofUuidBox(file)).equals(FIXTURE)).toBe(true);
    expect(extractProofUuidBox(FIXTURE)).toBeNull();
    // re-appending replaces instead of stacking
    expect(Buffer.from(appendProofUuidBox(file, manifest)).equals(file)).toBe(true);
  });
});

describe("Ed25519", () => {
  it("signature verifies, and fails on an edited manifest", async () => {
    const { manifest } = await captureFixture();
    expect(await verifyManifestSignature(manifest)).toBe(true);
    const edited: ProofManifest = { ...manifest, liveness_summary: { ...manifest.liveness_summary, chromatic_r: 0.99 } };
    expect(await verifyManifestSignature(edited)).toBe(false);
    const otherKey = await generateDeviceKey();
    expect(await verifyManifestSignature({ ...manifest, device_pub_key: otherKey.publicKeyB64 })).toBe(false);
    expect(await verifyManifestSignature({ ...manifest, signature: "garbage" })).toBe(false);
  });
});

describe("verifyMp4Buffer", () => {
  it("untouched capture -> VERIFIED HUMAN ORIGINAL, all blocks valid", async () => {
    const { file } = await captureFixture();
    const r = await verifyMp4Buffer(file, { ledgerMatch: true });
    expect(r.tier).toBe("verified_human_original");
    expect(r.signature_valid && r.chain_valid && r.ledger_match && r.liveness_passed).toBe(true);
    expect(r.chunks.map((c) => c.status)).toEqual(["valid", "valid", "valid", "valid"]);
    expect(r.chunks.every((c) => c.actual_hash === c.expected_hash)).toBe(true);
  });

  it("flipping one byte in fragment 3 fails only block 3", async () => {
    const { file, frags } = await captureFixture();
    const bad = file.slice();
    const f3 = frags[2]!;
    bad[f3.mdat.offset + f3.mdat.headerSize + 50]! ^= 0xff;
    const r = await verifyMp4Buffer(bad);
    expect(r.tier).toBe("tampered");
    expect(r.signature_valid).toBe(true);
    expect(r.chunks.map((c) => c.status)).toEqual(["valid", "valid", "tampered", "valid"]);
  });

  it("a removed fragment shows as missing, neighbours stay valid", async () => {
    const { file, frags } = await captureFixture();
    const f2 = frags[1]!;
    const cut = concatBytes(file.subarray(0, f2.offset), file.subarray(f2.offset + f2.size));
    const r = await verifyMp4Buffer(cut);
    expect(r.tier).toBe("tampered");
    expect(r.chunks.map((c) => c.status)).toEqual(["valid", "missing", "valid", "valid"]);
  });

  it("an edited embedded manifest fails the signature", async () => {
    const { manifest, frags } = await captureFixture();
    const forged = { ...manifest, captured_at_iso: "2030-01-01T00:00:00.000Z" };
    const r = await verifyMp4Buffer(appendProofUuidBox(FIXTURE, forged));
    expect(r.signature_valid).toBe(false);
    expect(r.tier).toBe("tampered");
    expect(r.chunks).toHaveLength(frags.length);
  });

  it("no proof box -> unverified; low chromatic r -> failed_liveness; ledger mismatch -> tampered", async () => {
    expect((await verifyMp4Buffer(FIXTURE)).tier).toBe("unverified");
    const weak = await captureFixture({ r: 0.1 });
    expect((await verifyMp4Buffer(weak.file)).tier).toBe("failed_liveness");
    const ok = await captureFixture();
    expect((await verifyMp4Buffer(ok.file, { ledgerMatch: false })).tier).toBe("tampered");
  });

  it("ignores forged client chromatic_r=0.99 and passed=true when cheek deltas are flat", async () => {
    const key = await generateDeviceKey();
    const chain = await HashChain.start("sess-forged", "nonce-forged", key.publicKeyB64);
    const frags = extractFragments(FIXTURE);
    const flatLiveness: ChunkLiveness = {
      flash_states: ["neutral", "left_red_right_cyan", "left_cyan_right_red"],
      left_cheek_rb_delta: [0, 0, 0],
      right_cheek_rb_delta: [0, 0, 0],
      chromatic_correlation: 0.99,
      face_detected: true,
    };
    for (const f of frags) {
      await chain.append({ start_ms: f.index * 2000, end_ms: f.index * 2000 + 2000, fragmentBytes: f.bytes, liveness: flatLiveness });
    }
    const manifest = await signManifest({
      protocol_version: PROTOCOL_VERSION,
      session_id: "sess-forged",
      server_nonce: "nonce-forged",
      challenge_seed: "seed-forged",
      captured_at_iso: "2026-12-05T18:00:00.000Z",
      capture_mode: "web_desktop",
      device_pub_key: key.publicKeyB64,
      chunks: chain.chunks,
      root_hash: chain.rootHash,
      liveness_summary: {
        passed: true,
        preset: "indoor",
        threshold: 0.55,
        chromatic_r: 0.99,
        depth_confidence: 0.9,
        sensor_fusion_present: false,
        hardware_attested: false,
      },
    }, key.privateKey);
    const r = await verifyMp4Buffer(appendProofUuidBox(FIXTURE, manifest), { ledgerMatch: true });
    expect(r.signature_valid && r.chain_valid).toBe(true);
    expect(r.liveness_passed).toBe(false);
    expect(r.tier).toBe("failed_liveness");
  });
});
