import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChunkVerification, ProofManifest, TrustTier } from "@hp/schema";
import type { FullVerificationReport } from "../verifier/verifyPipeline";
import { recordOutcome } from "../record/recordOutcome";
import { VerdictCard } from "./CheckVideo";
import {
  MAX_CHECK_FILE_BYTES,
  explorerUrlForAnchor,
  formatClock,
  timelineOf,
  validateVideoFile,
  verdictFromReport,
  type Verdict,
} from "./verdict";

const HEX = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
// #4 / T35: none of this may reach a product page.
const FORBIDDEN = /\b(sha|ed25519|ml-dsa|webauthn|jwt|token|ledger|hash|chain|nonce|session|block|signature|manifest|tier|uuid)\b|r\s*=|[0-9a-f]{16,}/i;

function chunk(i: number, status: ChunkVerification["status"]): ChunkVerification {
  return { index: i, start_ms: i * 2000, end_ms: i * 2000 + 2000, status, expected_hash: HEX, actual_hash: status === "valid" ? HEX : HEX.replace("9", "a") };
}

function report(tier: TrustTier, opts: { chunks?: ChunkVerification[]; reasons?: string[]; manifest?: boolean; soft?: boolean; parseError?: string } = {}): FullVerificationReport {
  const manifest = opts.manifest === false ? null : ({ captured_at_iso: "2026-12-05T18:00:00.000Z", session_id: HEX, root_hash: HEX } as unknown as ProofManifest);
  return {
    verification: {
      tier,
      manifest,
      signature_valid: tier !== "tampered",
      chain_valid: tier !== "tampered",
      ledger_match: false,
      liveness_passed: tier !== "failed_liveness",
      hardware_attested: false,
      chunks: opts.chunks ?? [0, 1, 2, 3].map((i) => chunk(i, "valid")),
      reasons: opts.reasons ?? [`Chunk ${HEX} hash mismatch`, "Ed25519 signature invalid", "Ledger not checked"],
    },
    ledgerStatus: "skipped",
    ledgerProof: null,
    ledgerError: "Ledger unreachable",
    softLookupStatus: opts.soft ? "matched" : "skipped",
    softLookupMatch: opts.soft
      ? { session_id: HEX, video_match: 97, audio_match: 91, offset_s: 0, ledger: { ledger_index: 1, session_id: HEX, root_hash: HEX, prev_ledger_hash: HEX, ledger_hash: HEX, hardware_attested: false, created_at_iso: "2026-12-04T10:00:00.000Z" } }
      : null,
    mp4Info: { boxCount: opts.parseError ? 0 : 11, fragmentCount: 4, hasProofBox: opts.manifest !== false, parseError: opts.parseError ?? null },
    fileSizeBytes: 1000,
    verifiedAtIso: "2026-12-05T19:00:00.000Z",
  };
}

function visibleText(v: Verdict): string {
  return renderToStaticMarkup(createElement(VerdictCard, { verdict: v })).replace(/<[^>]+>/g, " ");
}

function expectPlain(v: Verdict) {
  const text = visibleText(v);
  expect(text).not.toMatch(FORBIDDEN);
  // titles (tooltips) of the timeline bar are visible on hover too
  const titles = [...renderToStaticMarkup(createElement(VerdictCard, { verdict: v })).matchAll(/title="([^"]*)"/g)].map((m) => m[1]);
  for (const t of titles) expect(t).not.toMatch(FORBIDDEN);
  return text;
}

describe("verdictFromReport (D-018)", () => {
  it("verified original -> 'Verified' with the recording date, all-green bar", () => {
    const v = verdictFromReport(report("verified_human_original"));
    expect(v.kind).toBe("verified");
    expect(v.title).toBe("Verified: recorded by a real person, not edited");
    expect(v.sentences[0]).toMatch(/^Recorded on .*2026/);
    expect(v.timeline).toEqual([{ startMs: 0, endMs: 8000, ok: true }]);
    expectPlain(v);
  });

  it("one edited part -> 'Edited between 0:04 and 0:06' from the failed chunk times", () => {
    const v = verdictFromReport(report("tampered", { chunks: [chunk(0, "valid"), chunk(1, "valid"), chunk(2, "tampered"), chunk(3, "valid")] }));
    expect(v.kind).toBe("edited");
    expect(v.title).toBe("Edited between 0:04 and 0:06");
    expect(v.timeline.map((s) => s.ok)).toEqual([true, false, true]);
    const text = expectPlain(v);
    expect(text).toContain("Edited between 0:04 and 0:06");
  });

  it("adjacent edited parts merge; separate ones are listed", () => {
    const merged = verdictFromReport(report("tampered", { chunks: [chunk(0, "valid"), chunk(1, "tampered"), chunk(2, "missing"), chunk(3, "valid")] }));
    expect(merged.title).toBe("Edited between 0:02 and 0:06");
    const two = verdictFromReport(report("tampered", { chunks: [chunk(0, "tampered"), chunk(1, "valid"), chunk(2, "valid"), chunk(3, "tampered")] }));
    expect(two.title).toBe("Edited in 2 places");
    expect(two.sentences[0]).toBe("These parts no longer match what was recorded: 0:00–0:02 and 0:06–0:08. The rest is original.");
    expectPlain(two);
  });

  it("tampered with every chunk intact (e.g. proof edited) -> 'Edited after recording'", () => {
    const v = verdictFromReport(report("tampered"));
    expect(v.title).toBe("Edited after recording");
    expectPlain(v);
  });

  it("soft-bind match -> 'Re-uploaded copy of a verified original'", () => {
    const v = verdictFromReport(report("matched_source_reencoded", { manifest: false, soft: true, chunks: [] }));
    expect(v.kind).toBe("reuploaded");
    expect(v.title).toBe("Re-uploaded copy of a verified original");
    expect(v.sentences[1]).toBe("The picture and sound match the original.");
    expectPlain(v);
    const voice = verdictFromReport(
      report("matched_source_reencoded", { manifest: false, soft: true, chunks: [], reasons: ["WARNING: Visual source verified (97% video match), but AUDIO WAS ALTERED (12% audio match)"] }),
    );
    expect(voice.sentences[1]).toBe("The picture matches the original, but the sound has been changed.");
    expectPlain(voice);
  });

  it("failed liveness -> 'Not verified' with a plain reason", () => {
    const v = verdictFromReport(report("failed_liveness"));
    expect(v.kind).toBe("not_verified");
    expect(v.title).toBe("Not verified");
    expect(v.sentences[0]).toMatch(/couldn't confirm that a real person/);
    expectPlain(v);
  });

  it("no proof at all / unreadable file -> 'Not verified'", () => {
    const none = verdictFromReport(report("unverified", { manifest: false, chunks: [] }));
    expect(none.title).toBe("Not verified");
    expect(none.sentences[0]).toMatch(/no proof of who recorded it/);
    expectPlain(none);
    const junk = verdictFromReport(report("unverified", { manifest: false, chunks: [], parseError: "box size 0 at offset 0x00" }));
    expect(junk.sentences[0]).toBe("We couldn't read this file as a video.");
    expectPlain(junk);
  });

  it("renders Check on blockchain link only when anchored on a public explorer (T57 / T60)", () => {
    const anchoredReport = report("verified_human_original");
    anchoredReport.ledgerProof = {
      ledger: {
        ledger_index: 1,
        session_id: HEX,
        root_hash: HEX,
        prev_ledger_hash: HEX,
        ledger_hash: HEX,
        hardware_attested: false,
        created_at_iso: "2026-12-05T18:00:00.000Z",
        anchor: {
          chain_id: 84532,
          contract: "0x1234567890abcdef1234567890abcdef12345678",
          tx_hash: `0x${HEX}`,
          anchored_at_iso: "2026-12-05T18:01:00.000Z",
        },
      },
      manifest: anchoredReport.verification.manifest!,
      live_chunks_notarized: 4,
      live_chain_matches_manifest: true,
    };
    const anchored = verdictFromReport(anchoredReport);
    expect(anchored.publicRecordUrl).toBe(`https://sepolia.basescan.org/tx/0x${HEX}`);
    const anchoredHtml = renderToStaticMarkup(createElement(VerdictCard, { verdict: anchored }));
    expect(anchoredHtml).toContain('data-testid="check-blockchain-btn"');
    expect(anchoredHtml).toContain(`href="https://sepolia.basescan.org/tx/0x${HEX}"`);
    const anchoredText = expectPlain(anchored);
    expect(anchoredText).toContain("Check on blockchain");

    // Unknown/local chain or unanchored -> null URL, nothing rendered (no disabled button or note)
    expect(explorerUrlForAnchor({ chain_id: 31337, contract: "0x0", tx_hash: `0x${HEX}`, anchored_at_iso: "" })).toBeNull();
    const unanchored = verdictFromReport(report("verified_human_original"));
    expect(unanchored.publicRecordUrl).toBeNull();
    const unanchoredHtml = renderToStaticMarkup(createElement(VerdictCard, { verdict: unanchored }));
    expect(unanchoredHtml).not.toContain("check-blockchain-btn");
    expect(unanchoredHtml).not.toContain("Check on blockchain");
    expect(unanchoredHtml).not.toContain("unlock once anchoring");
    expectPlain(unanchored);
  });
});

describe("helpers", () => {
  it("formatClock", () => {
    expect([0, 4000, 6000, 65_000].map(formatClock)).toEqual(["0:00", "0:04", "0:06", "1:05"]);
  });
  it("timelineOf sorts and merges", () => {
    expect(timelineOf([chunk(1, "valid"), chunk(0, "valid"), chunk(2, "missing")])).toEqual([
      { startMs: 0, endMs: 4000, ok: true },
      { startMs: 4000, endMs: 6000, ok: false },
    ]);
  });
});

describe("recordOutcome (/record)", () => {
  const result = (passed: boolean) => ({ manifest: { liveness_summary: { passed } } }) as never;
  it("maps capture states to plain messages", () => {
    expect(recordOutcome({ phase: "recording", result: null })).toBeNull();
    expect(recordOutcome({ phase: "done", result: result(true) })!.message).toBe(
      "Saved. This video carries hidden proof that a real person recorded it.",
    );
    expect(recordOutcome({ phase: "done", result: result(false) })!.message).toBe(
      "We couldn't confirm a real person. Try better lighting and look at the screen.",
    );
    expect(recordOutcome({ phase: "error", result: null })!.kind).toBe("failed");
    for (const s of ["done", "error"] as const) {
      for (const p of [true, false]) {
        const o = recordOutcome({ phase: s, result: s === "done" ? result(p) : null })!;
        expect(`${o.title} ${o.message}`).not.toMatch(FORBIDDEN);
      }
    }
  });
});

describe("validateVideoFile (/check, T46)", () => {
  it("accepts normal MP4 and unknown-mime .mp4 files", () => {
    expect(validateVideoFile({ name: "clip.mp4", size: 250_000, type: "video/mp4" })).toBeNull();
    expect(validateVideoFile({ name: "clip.mp4", size: 250_000, type: "" })).toBeNull();
    expect(
      validateVideoFile({ name: "recording.bin", size: 250_000, type: "application/octet-stream" }),
    ).toBeNull();
  });

  it("rejects empty, oversized, and non-video files with plain messages", () => {
    const empty = validateVideoFile({ name: "empty.mp4", size: 0, type: "video/mp4" });
    expect(empty?.kind).toBe("empty");

    const huge = validateVideoFile({
      name: "movie.mp4",
      size: MAX_CHECK_FILE_BYTES + 1,
      type: "video/mp4",
    });
    expect(huge?.kind).toBe("too_large");
    expect(huge?.message).toMatch(/too large/i);

    const png = validateVideoFile({ name: "photo.png", size: 5000, type: "image/png" });
    expect(png?.kind).toBe("not_video");
    expect(png?.message).toMatch(/video/i);

    const pdfNoMime = validateVideoFile({ name: "document.pdf", size: 5000, type: "" });
    expect(pdfNoMime?.kind).toBe("not_video");

    for (const err of [empty, huge, png, pdfNoMime]) {
      expect(err!.message).not.toMatch(FORBIDDEN);
    }
  });
});
