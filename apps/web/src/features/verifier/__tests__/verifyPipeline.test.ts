import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type ChunkLiveness,
  type ProofManifest,
  type ProofResponse,
  type UnsignedManifest,
} from "@hp/schema";
import {
  HashChain,
  appendProofUuidBox,
  extractFragments,
  generateDeviceKey,
  signManifest,
  walkTopLevelBoxes,
} from "../../../../../../packages/core/index";
import {
  consumePendingVerifierMedia,
  extractRouterHandoff,
  setPendingVerifierMedia,
} from "../handoff";
import { verifyVideoBuffer } from "../verifyPipeline";

const FIXTURE_PATH = resolve(
  import.meta.dirname,
  "../../../../../../packages/core/test/fixtures/sample-webcodecs.mp4",
);
const RAW_MP4 = new Uint8Array(readFileSync(FIXTURE_PATH));

function sampleLiveness(r: number): ChunkLiveness {
  return {
    flash_states: ["left_red_right_cyan", "left_cyan_right_red", "left_red_right_cyan"],
    left_cheek_rb_delta: [0.02, -0.02, 0.02],
    right_cheek_rb_delta: [-0.02, 0.02, -0.02],
    chromatic_correlation: r,
    face_detected: true,
  };
}

async function buildSignedFixture(opts?: {
  chromaticR?: number;
  livenessPassed?: boolean;
  sessionId?: string;
}): Promise<{ mp4: Uint8Array; manifest: ProofManifest }> {
  const chromaticR = opts?.chromaticR ?? 0.88;
  const passed = opts?.livenessPassed ?? chromaticR >= 0.55;
  const sessionId = opts?.sessionId ?? "sess-verifier-test-01";
  const serverNonce = "nonce-verifier-test-01";

  const key = await generateDeviceKey();
  const walk = walkTopLevelBoxes(RAW_MP4);
  const fragments = extractFragments(RAW_MP4, walk.boxes);
  const chain = await HashChain.start(sessionId, serverNonce, key.publicKeyB64);

  for (let i = 0; i < fragments.length; i++) {
    await chain.append({
      start_ms: i * 2000,
      end_ms: (i + 1) * 2000,
      fragmentBytes: fragments[i]!.bytes,
      liveness: sampleLiveness(chromaticR),
    });
  }

  const unsigned: UnsignedManifest = {
    protocol_version: PROTOCOL_VERSION,
    session_id: sessionId,
    server_nonce: serverNonce,
    challenge_seed: "seed-1234",
    captured_at_iso: "2026-12-05T18:00:00.000Z",
    capture_mode: "web_desktop",
    device_pub_key: key.publicKeyB64,
    chunks: chain.chunks,
    root_hash: chain.rootHash,
    liveness_summary: {
      passed,
      preset: "indoor",
      threshold: 0.55,
      chromatic_r: chromaticR,
      depth_confidence: Math.max(0, Math.min(1, chromaticR)),
      sensor_fusion_present: false,
      hardware_attested: false,
    },
  };

  const manifest = await signManifest(unsigned, key.privateKey);
  const mp4 = appendProofUuidBox(RAW_MP4, manifest);
  return { mp4, manifest };
}

function makeProofResponse(manifest: ProofManifest, rootHashOverride?: string): ProofResponse {
  return {
    ledger: {
      ledger_index: 7,
      session_id: manifest.session_id,
      root_hash: rootHashOverride ?? manifest.root_hash,
      prev_ledger_hash: "0".repeat(64),
      ledger_hash: "a".repeat(64),
      hardware_attested: false,
      created_at_iso: "2026-12-05T18:00:05.000Z",
    },
    manifest,
    live_chunks_notarized: manifest.chunks.length,
    live_chain_matches_manifest: true,
  };
}

describe("Verifier pipeline (T09)", () => {
  it("marks raw MP4 without uuid box as UNVERIFIED", async () => {
    const report = await verifyVideoBuffer(RAW_MP4, { offlineOnly: true });
    expect(report.verification.tier).toBe("unverified");
    expect(report.mp4Info.hasProofBox).toBe(false);
    expect(report.mp4Info.fragmentCount).toBe(4);
    expect(report.ledgerStatus).toBe("skipped");
  });

  it("verifies a signed MP4 offline as VERIFIED HUMAN ORIGINAL with 4/4 valid blocks", async () => {
    const { mp4 } = await buildSignedFixture();
    const report = await verifyVideoBuffer(mp4, { offlineOnly: true });

    expect(report.verification.tier).toBe("verified_human_original");
    expect(report.verification.signature_valid).toBe(true);
    expect(report.verification.chain_valid).toBe(true);
    expect(report.verification.liveness_passed).toBe(true);
    expect(report.ledgerStatus).toBe("offline");
    expect(report.verification.chunks).toHaveLength(4);
    expect(report.verification.chunks.every((c) => c.status === "valid")).toBe(true);
  });

  it("matches GET /api/proof/:id when the ledger record agrees with the manifest", async () => {
    const { mp4, manifest } = await buildSignedFixture();
    const proofPayload = makeProofResponse(manifest);

    const mockFetch: typeof fetch = async (input) => {
      expect(String(input)).toBe(`/api/proof/${manifest.session_id}`);
      return new Response(JSON.stringify(proofPayload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const report = await verifyVideoBuffer(mp4, { fetchFn: mockFetch });
    expect(report.verification.tier).toBe("verified_human_original");
    expect(report.verification.ledger_match).toBe(true);
    expect(report.ledgerStatus).toBe("matched");
    expect(report.ledgerProof?.ledger.ledger_index).toBe(7);
  });

  it("pinpoints exact Block #3 (index 2) as TAMPERED when 1 byte in fragment 3 flips", async () => {
    const { mp4 } = await buildSignedFixture();
    const mutated = new Uint8Array(mp4);
    const frags = extractFragments(mutated, walkTopLevelBoxes(mutated).boxes);
    const targetFrag = frags[2]!;
    // Flip a byte inside fragment #3's mdat payload
    mutated[targetFrag.mdat.offset + targetFrag.mdat.size - 10]! ^= 0xff;

    const report = await verifyVideoBuffer(mutated, { offlineOnly: true });
    expect(report.verification.tier).toBe("tampered");
    expect(report.verification.chunks.map((c) => c.status)).toEqual([
      "valid",
      "valid",
      "tampered",
      "valid",
    ]);
    expect(report.verification.chunks[2]!.actual_hash).not.toBe(
      report.verification.chunks[2]!.expected_hash,
    );
  });

  it("marks file TAMPERED if ledger returns a mismatched root_hash", async () => {
    const { mp4, manifest } = await buildSignedFixture();
    const mismatched = makeProofResponse(manifest, "f".repeat(64));

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify(mismatched), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const report = await verifyVideoBuffer(mp4, { fetchFn: mockFetch });
    expect(report.ledgerStatus).toBe("mismatch");
    expect(report.verification.ledger_match).toBe(false);
    expect(report.verification.tier).toBe("tampered");
  });

  it("handles 404 from local ledger gracefully without breaking offline fixtures", async () => {
    const { mp4 } = await buildSignedFixture();
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "Proof not found" }), { status: 404 });

    const report = await verifyVideoBuffer(mp4, { fetchFn: mockFetch });
    expect(report.ledgerStatus).toBe("not_found");
    expect(report.verification.ledger_match).toBe(false);
    expect(report.verification.tier).toBe("verified_human_original");
  });

  it("classifies flat-screen low chromatic_r as FAILED LIVENESS", async () => {
    const { mp4 } = await buildSignedFixture({ chromaticR: 0.14, livenessPassed: false });
    const report = await verifyVideoBuffer(mp4, { offlineOnly: true });
    expect(report.verification.tier).toBe("failed_liveness");
    expect(report.verification.liveness_passed).toBe(false);
  });

  it("recovers MATCHED SOURCE via POST /api/lookup-soft when uuid proof box is stripped", async () => {
    const fakeLedgerMatch = {
      session_id: "sess-original-2080",
      video_match: 95,
      audio_match: 42,
      offset_s: 1,
      ledger: {
        ledger_index: 7,
        session_id: "sess-original-2080",
        root_hash: "a".repeat(64),
        prev_ledger_hash: "0".repeat(64),
        ledger_hash: "b".repeat(64),
        hardware_attested: false,
        created_at_iso: "2026-12-05T19:00:00.000Z",
      },
    };
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ match: fakeLedgerMatch }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const report = await verifyVideoBuffer(RAW_MP4, {
      fetchFn: mockFetch,
      collectFingerprintsFn: async () => ({
        face_dhashes: ["0123456789abcdef", "0123456789abcdee", "0123456789abcded"],
        frame_dhashes: ["fedcba9876543210", "fedcba9876543211", "fedcba9876543212"],
        audio_fingerprints: ["1111111111111111", "2222222222222222", "3333333333333333"],
      }),
    });

    expect(report.softLookupStatus).toBe("matched");
    expect(report.softLookupMatch?.session_id).toBe("sess-original-2080");
    expect(report.verification.tier).toBe("matched_source_reencoded");
    expect(report.verification.ledger_match).toBe(true);
    expect(report.verification.reasons.some((r) => r.includes("AUDIO WAS ALTERED"))).toBe(true);
  });

  it("supports both imperative and router state in-memory media handoff", () => {
    const sample = new Uint8Array([1, 2, 3, 4]);
    setPendingVerifierMedia({ bytes: sample, filename: "clip.mp4", sourceLabel: "Capture" });
    const consumed = consumePendingVerifierMedia();
    expect(consumed?.filename).toBe("clip.mp4");
    expect(consumePendingVerifierMedia()).toBeNull();

    const fromRouter = extractRouterHandoff({
      bytes: sample,
      filename: "tampered.mp4",
      source: "Tamper Lab",
    });
    expect(fromRouter?.filename).toBe("tampered.mp4");
    expect(fromRouter?.sourceLabel).toBe("Tamper Lab");
  });
});
