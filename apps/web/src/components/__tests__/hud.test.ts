import { describe, expect, it } from "vitest";
import type { TrustTier } from "@hp/schema";
import {
  TRUST_TIER_META,
  formatBlockNumber,
  formatTimeRange,
  formatTimestamp,
  sanitizeUiError,
  truncateHash,
} from "../index";

describe("2080 HUD helpers", () => {
  it("formats truncated hashes as 9f4a…c21b", () => {
    expect(
      truncateHash("9f4a81b0c3e7d52a19b48f01a7e94c31280f6b9a5c7e12d4b0f9e8a134d7c21b"),
    ).toBe("9f4a…c21b");
    expect(truncateHash(null)).toBe("————");
    expect(truncateHash("abcdef")).toBe("abcdef");
  });

  it("formats timestamps and block numbers cleanly", () => {
    expect(formatTimestamp(0)).toBe("00:00");
    expect(formatTimestamp(4000)).toBe("00:04");
    expect(formatTimestamp(65000)).toBe("01:05");
    expect(formatTimeRange(4000, 6000)).toBe("00:04–00:06");
    expect(formatBlockNumber(0)).toBe("#01");
    expect(formatBlockNumber(9)).toBe("#10");
  });

  it("defines metadata and valid palettes for every TrustTier", () => {
    const tiers: TrustTier[] = [
      "verified_human_original",
      "matched_source_reencoded",
      "tampered",
      "failed_liveness",
      "unverified",
    ];
    for (const tier of tiers) {
      expect(TRUST_TIER_META[tier].label.length).toBeGreaterThan(0);
      expect(["emerald", "amber", "crimson", "slate"]).toContain(TRUST_TIER_META[tier].palette);
    }
  });

  it("sanitizes raw server errors, paths, stack traces, and 5xx payloads (D-016)", () => {
    expect(sanitizeUiError("Expected at least 3 fMP4 fragments", "Fallback", 400)).toBe(
      "Expected at least 3 fMP4 fragments",
    );
    expect(sanitizeUiError("FFmpeg failed at C:\\Users\\ALEX\\tmp.mp4", "Generic error", 400)).toBe(
      "Generic error",
    );
    expect(sanitizeUiError("SQLITE_BUSY: database is locked", "Service error", 400)).toBe(
      "Service error",
    );
    expect(sanitizeUiError("Clean-looking text on 500", "Server unavailable", 500)).toBe(
      "Server unavailable",
    );
    expect(sanitizeUiError("Error: boom\n    at handler (/app/server.ts:42:1)", "Fallback")).toBe(
      "Fallback",
    );
  });
});
