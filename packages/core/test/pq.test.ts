import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type ProofManifest, type UnsignedManifest } from "@hp/schema";
import {
  HashChain,
  PQ_PUBLIC_KEY_BYTES,
  PQ_SIGNATURE_BYTES,
  appendProofUuidBox,
  extractFragments,
  fromBase64,
  generateDeviceKey,
  generatePqKey,
  pqSign,
  pqVerify,
  signHybrid,
  signManifest,
  utf8,
  verifyHybrid,
  verifyManifestSignatures,
  verifyMp4Buffer,
} from "../index";

const FIXTURE = new Uint8Array(readFileSync(new URL("./fixtures/sample-webcodecs.mp4", import.meta.url)));

async function capture(opts: { pq: boolean }) {
  const key = await generateDeviceKey();
  const pq = opts.pq ? generatePqKey() : undefined;
  const chain = await HashChain.start("sess-pq", "nonce-pq", key.publicKeyB64);
  for (const f of extractFragments(FIXTURE)) {
    await chain.append({
      start_ms: f.index * 2000,
      end_ms: f.index * 2000 + 2000,
      fragmentBytes: f.bytes,
      liveness: {
        flash_states: ["neutral", "left_red_right_cyan", "left_cyan_right_red"],
        left_cheek_rb_delta: [0, 0.08, -0.08],
        right_cheek_rb_delta: [0, -0.08, 0.08],
        chromatic_correlation: 0.9,
        face_detected: true,
      },
    });
  }
  const unsigned: UnsignedManifest = {
    protocol_version: PROTOCOL_VERSION,
    session_id: "sess-pq",
    server_nonce: "nonce-pq",
    challenge_seed: "seed",
    captured_at_iso: "2026-12-05T20:00:00.000Z",
    capture_mode: "web_desktop",
    device_pub_key: key.publicKeyB64,
    chunks: chain.chunks,
    root_hash: chain.rootHash,
    liveness_summary: {
      passed: true,
      preset: "indoor",
      threshold: 0.55,
      chromatic_r: 0.9,
      depth_confidence: 0.9,
      sensor_fusion_present: false,
      hardware_attested: false,
    },
  };
  const manifest = await signManifest(unsigned, key.privateKey, pq);
  return { manifest, file: appendProofUuidBox(FIXTURE, manifest), pq };
}

describe("ML-DSA-65 primitives", () => {
  it("keys and signatures have FIPS 204 sizes; verify never throws", () => {
    const k = generatePqKey(new Uint8Array(32).fill(7));
    expect(k.publicKey.length).toBe(PQ_PUBLIC_KEY_BYTES);
    const msg = utf8("hello 2080");
    const sig = pqSign(k.secretKey, msg);
    expect(fromBase64(sig).length).toBe(PQ_SIGNATURE_BYTES);
    expect(pqVerify(k.publicKeyB64, msg, sig)).toBe(true);
    expect(pqVerify(k.publicKeyB64, utf8("hello 2081"), sig)).toBe(false);
    expect(pqVerify(k.publicKeyB64, msg, "garbage")).toBe(false);
    expect(pqVerify("short", msg, sig)).toBe(false);
    // deterministic keygen from a seed
    expect(generatePqKey(new Uint8Array(32).fill(7)).publicKeyB64).toBe(k.publicKeyB64);
  });

  it("signHybrid / verifyHybrid: both over the same bytes; one flipped byte breaks both", async () => {
    const ed = await generateDeviceKey();
    const pq = generatePqKey();
    const data = utf8('{"session_id":"x","r":0.9}');
    const sig = await signHybrid(data, { ed25519: ed.privateKey, pq });
    const keys = { device_pub_key: ed.publicKeyB64, pq_pub_key: pq.publicKeyB64 };
    expect(await verifyHybrid(data, keys, sig)).toEqual({ classical: true, pq: true, quantum_safe: true, valid: true });
    const flipped = data.slice();
    flipped[5]! ^= 0x01;
    expect(await verifyHybrid(flipped, keys, sig)).toEqual({ classical: false, pq: false, quantum_safe: false, valid: false });
  });
});

describe("hybrid manifests (D-015)", () => {
  it("valid hybrid capture verifies as quantum-safe", async () => {
    const { manifest, file, pq } = await capture({ pq: true });
    expect(manifest.pq_pub_key).toBe(pq!.publicKeyB64);
    expect(manifest.pq_signature).toBeDefined();
    expect(await verifyManifestSignatures(manifest)).toEqual({ classical: true, pq: true, quantum_safe: true, valid: true });
    const v = await verifyMp4Buffer(file);
    expect(v.tier).toBe("verified_human_original");
    expect(v.signature_valid).toBe(true);
    expect(v.quantum_safe).toBe(true);
  });

  it("an edited manifest breaks BOTH signatures", async () => {
    const { manifest } = await capture({ pq: true });
    const edited: ProofManifest = { ...manifest, captured_at_iso: "2030-01-01T00:00:00.000Z" };
    expect(await verifyManifestSignatures(edited)).toEqual({ classical: false, pq: false, quantum_safe: false, valid: false });
    expect((await verifyMp4Buffer(appendProofUuidBox(FIXTURE, edited))).tier).toBe("tampered");
  });

  it("stripping or swapping the PQ signature -> tampered (classical alone is not enough)", async () => {
    const { manifest } = await capture({ pq: true });
    const { pq_signature: _drop, ...stripped } = manifest;
    const v1 = await verifyMp4Buffer(appendProofUuidBox(FIXTURE, stripped as ProofManifest));
    expect(v1.tier).toBe("tampered");
    expect(v1.quantum_safe).toBe(false);
    expect(v1.reasons.some((r) => r.includes("ML-DSA-65"))).toBe(true);

    const other = await capture({ pq: true });
    const swapped = { ...manifest, pq_signature: other.manifest.pq_signature };
    expect((await verifyMp4Buffer(appendProofUuidBox(FIXTURE, swapped))).tier).toBe("tampered");
  });

  it("removing pq_pub_key to downgrade to classical breaks the Ed25519 signature", async () => {
    const { manifest } = await capture({ pq: true });
    const { pq_pub_key: _k, pq_signature: _s, ...downgraded } = manifest;
    const v = await verifyMp4Buffer(appendProofUuidBox(FIXTURE, downgraded as ProofManifest));
    expect(v.signature_valid).toBe(false);
    expect(v.tier).toBe("tampered");
  });

  it("legacy classical-only files still verify, with quantum_safe false", async () => {
    const { manifest, file } = await capture({ pq: false });
    expect(manifest.pq_pub_key).toBeUndefined();
    expect(manifest.pq_signature).toBeUndefined();
    const v = await verifyMp4Buffer(file);
    expect(v.tier).toBe("verified_human_original");
    expect(v.quantum_safe).toBe(false);
    expect(v.reasons).toContain("Classical signature only (no post-quantum key): not quantum-safe");
  });
});
