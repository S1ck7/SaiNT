import { describe, expect, it } from "vitest";
import { CORE_TAMPER_ATTACKS, getAttackSpec } from "../attacks";
import {
  buildAttackedFilename,
  parseAffectedChunksHeader,
  runTamperAttack,
} from "../tamperClient";

describe("Tamper Lab client (T11)", () => {
  it("exposes the 3 core attacks matching T10 API routes", () => {
    expect(CORE_TAMPER_ATTACKS.map((a) => a.id)).toEqual([
      "swap-audio",
      "modify-frame",
      "splice-cut",
    ]);
    expect(getAttackSpec("swap-audio").targetChunkIndex).toBe(2);
    expect(getAttackSpec("modify-frame").targetChunkIndex).toBe(2);
    expect(getAttackSpec("splice-cut").targetChunkIndex).toBe(1);
  });

  it("parses X-Tamper-Affected-Chunks and builds attacked filenames", () => {
    expect(parseAffectedChunksHeader("2")).toEqual([2]);
    expect(parseAffectedChunksHeader("1, 2")).toEqual([1, 2]);
    expect(parseAffectedChunksHeader(null)).toEqual([]);
    expect(buildAttackedFilename("witness.mp4", "swap-audio")).toBe("witness-swap-audio.mp4");
    expect(buildAttackedFilename("clip", "splice-cut")).toBe("clip-splice-cut.mp4");
  });

  it("posts raw octet-stream bytes to /api/tamper/:attack and returns attacked MP4 + affected chunks", async () => {
    const input = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
    const attacked = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0xaa, 0xbb]);

    let seenUrl = "";
    let seenMethod = "";
    let seenContentType = "";

    const mockFetch: typeof fetch = async (url, init) => {
      seenUrl = String(url);
      seenMethod = init?.method ?? "";
      seenContentType = new Headers(init?.headers).get("content-type") ?? "";
      return new Response(attacked, {
        status: 200,
        headers: {
          "Content-Type": "video/mp4",
          "X-Tamper-Affected-Chunks": "2",
        },
      });
    };

    const res = await runTamperAttack(input, "swap-audio", {
      sourceFilename: "demo.mp4",
      fetchFn: mockFetch,
    });

    expect(seenUrl).toBe("/api/tamper/swap-audio");
    expect(seenMethod).toBe("POST");
    expect(seenContentType).toBe("application/octet-stream");
    expect(res.filename).toBe("demo-swap-audio.mp4");
    expect(res.affectedChunks).toEqual([2]);
    expect(Array.from(res.mp4)).toEqual(Array.from(attacked));
    expect(res.originalSizeBytes).toBe(input.byteLength);
  });

  it("surfaces structured ApiError messages when the tamper endpoint rejects a clip", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "Expected at least 3 fMP4 fragments" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });

    await expect(
      runTamperAttack(new Uint8Array([1, 2, 3]), "modify-frame", { fetchFn: mockFetch }),
    ).rejects.toThrow("Expected at least 3 fMP4 fragments");
  });

  it("redacts raw 500 FFmpeg stderr and host file paths from UI errors (D-016)", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ error: "FFmpeg failed: spawnSync C:\\Users\\ALEX\\ffmpeg.exe ENOENT" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        },
      );

    await expect(
      runTamperAttack(new Uint8Array([1, 2, 3]), "swap-audio", { fetchFn: mockFetch }),
    ).rejects.toThrow("Tamper service error (HTTP 500). Please retry.");
  });
});
