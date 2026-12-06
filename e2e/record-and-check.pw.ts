import { readFile, writeFile } from "node:fs/promises";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { extractProofUuidBox } from "../packages/core/index";
import { DEFAULT_VISION_ESM_URL } from "../packages/liveness/src/cheekTracker";
import { assertBackendInvisible } from "./backendInvisible";
import { attachOfflineMonitor, isRemoteTarget } from "./offlineGuard";

// Launch a dedicated Chromium process for /record WebCodecs capture (avoids Windows Chromium
// fake-device NotFoundError / track-ended flakes when sharing a GPU process across specs).
test.use({
  launchOptions: {
    args: [
      "--use-fake-device-for-media-stream=fps=30",
      "--use-fake-ui-for-media-stream",
      "--disable-features=MediaFoundationVideoCapture",
      "--disable-accelerated-video-encode",
      "--disable-gpu",
    ],
  },
});
test.describe.configure({ retries: 1 });

async function recordAndDownloadClip(page: Page, testInfo: TestInfo, filename: string): Promise<string> {
  // /record and /check need a passed CAPTCHA first: without it the gate shows the human check instead.
  await page.goto("/record");
  await expect(page.getByTestId("human-gate")).toBeVisible();
  await expect(page.getByRole("button", { name: /^record$/i })).toHaveCount(0);
  // The fake camera cannot pass the real CAPTCHA here (covered in captcha-signup), so mark this tab as verified.
  await page.evaluate(() => sessionStorage.setItem("hp-human-access", "1"));
  await page.goto("/record");
  await expect(page.getByRole("heading", { name: "Record a video" })).toBeVisible();
  await assertBackendInvisible(page, "/record (idle)");

  await page.getByRole("button", { name: /record/i }).click();
  await expect(page.getByRole("status")).toBeVisible();
  // no red/cyan or white side panels at any time while filming; preview fills viewport cleanly.
  await expect(page.locator(".hp-flash-edge")).toHaveCount(0);
  const videoBox = await page.locator("video").boundingBox();
  const vp = page.viewportSize();
  if (videoBox && vp) {
    expect(videoBox.width).toBeGreaterThanOrEqual(vp.width - 2);
    expect(videoBox.height).toBeGreaterThanOrEqual(vp.height - 2);
  }
  await assertBackendInvisible(page, "/record (capturing)");

  // Record ~8 s (4 blocks; auto-stop is 2 min now), then press Stop and wait for the seal
  await expect(page.getByRole("status")).toContainText(/0:0[89]/, { timeout: 20_000 });
  await page.getByRole("button", { name: "Stop" }).click();
  const outcome = page.getByTestId("record-outcome");
  await expect(outcome).toBeVisible({ timeout: 35_000 });
  await expect(outcome).toHaveAttribute("data-kind", "saved");
  await expect(outcome).toContainText("Saved. This video carries hidden proof that a real person recorded it.");
  await assertBackendInvisible(page, "/record (outcome)");

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download video" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.mp4$/i);

  const savedPath = testInfo.outputPath(filename);
  await download.saveAs(savedPath);

  const bytes = await readFile(savedPath);
  const manifest = extractProofUuidBox(bytes);
  expect(manifest?.chunks.length).toBeGreaterThanOrEqual(4); // Stop at ~8 s: 4 blocks, 5 with a final partial one
  return savedPath;
}

/** Reads the video track's display width/height (16.16 fixed-point) from ISO-BMFF `moov -> trak -> tkhd`. */
function readMp4VideoDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tagAt = (pos: number) =>
    String.fromCharCode(bytes[pos]!, bytes[pos + 1]!, bytes[pos + 2]!, bytes[pos + 3]!);

  const findBoxes = (start: number, end: number, target: string): Array<{ start: number; end: number }> => {
    const out: Array<{ start: number; end: number }> = [];
    let pos = start;
    while (pos + 8 <= end) {
      const size = view.getUint32(pos, false);
      if (size < 8 || pos + size > end) break;
      if (tagAt(pos + 4) === target) out.push({ start: pos, end: pos + size });
      pos += size;
    }
    return out;
  };

  for (const moov of findBoxes(0, bytes.byteLength, "moov")) {
    for (const trak of findBoxes(moov.start + 8, moov.end, "trak")) {
      for (const tkhd of findBoxes(trak.start + 8, trak.end, "tkhd")) {
        const version = bytes[tkhd.start + 8]!;
        const dimOffset = tkhd.start + (version === 1 ? 96 : 84);
        if (dimOffset + 8 > tkhd.end) continue;
        const width = view.getUint32(dimOffset, false) >>> 16;
        const height = view.getUint32(dimOffset + 4, false) >>> 16;
        if (width > 0 && height > 0) return { width, height };
      }
    }
  }
  return null;
}

test("/record -> download -> /check shows Verified (D-036 no lights), and tampered copy shows Edited between 0:04 and 0:06", async ({
  page,
  request,
}, testInfo) => {
  const monitor = await attachOfflineMonitor(page);
  if (process.env.HP_E2E_LIVE_LIVENESS !== "1") {
    await page.route((url) => url.pathname === DEFAULT_VISION_ESM_URL, (route) => route.abort());
  }

  // 1. Record 4 blocks on /record (no side lights per D-036) and download .mp4
  const savedPath = await recordAndDownloadClip(page, testInfo, "recorded.mp4");
  await page.screenshot({ path: testInfo.outputPath("03-record-outcome.png"), fullPage: true });

  // 2. Upload the downloaded clip on /check -> plain "Verified" (signatures + hash chain intact, D-036)
  await page.goto("/check");
  await expect(page.getByRole("heading", { name: "Check a video" })).toBeVisible();
  await assertBackendInvisible(page, "/check (empty)");

  await page.locator('input[type="file"]').setInputFiles(savedPath);

  const verdict = page.getByTestId("verdict");
  await expect(verdict).toBeVisible({ timeout: 20_000 });
  await expect(verdict).toHaveAttribute("data-kind", "verified");
  await expect(verdict.getByRole("heading", { name: /Verified/ })).toBeVisible();
  await expect(verdict).toContainText("Nothing in the picture or sound has been changed");
  await assertBackendInvisible(page, "/check (verified)");
  await page.screenshot({ path: testInfo.outputPath("04-check-verified.png"), fullPage: true });

  // 3. Tamper block #3 (0:04-0:06) via dev tamper API and check on /check -> "Edited between 0:04 and 0:06"
  //    (Tamper API is disabled in production per D-024; skip only in remote prod runs.)
  if (!isRemoteTarget()) {
    const sourceBytes = await readFile(savedPath);
    const tamperRes = await request.post("/api/tamper/swap-audio", {
      headers: { "content-type": "application/octet-stream" },
      data: sourceBytes,
    });
    expect(tamperRes.ok(), `Tamper API failed with HTTP ${tamperRes.status()}`).toBe(true);
    expect(tamperRes.headers()["x-tamper-affected-chunks"]).toBe("2");

    const tamperedPath = testInfo.outputPath("tampered-swap-audio.mp4");
    await writeFile(tamperedPath, await tamperRes.body());

    await page.locator('input[type="file"]').setInputFiles(tamperedPath);

    await expect(verdict).toHaveAttribute("data-kind", "edited", { timeout: 20_000 });
    await expect(verdict.getByRole("heading", { name: "Edited between 0:04 and 0:06" })).toBeVisible();
    await assertBackendInvisible(page, "/check (edited)");
    await page.screenshot({ path: testInfo.outputPath("05-check-edited.png"), fullPage: true });
  }

  expect(monitor.externalRequests, "No off-domain requests allowed").toEqual([]);
});

test("phone portrait /record fills screen with no black bars/side lights and downloads an upright portrait MP4 that verifies", async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  try {
    const monitor = await attachOfflineMonitor(page);
    if (process.env.HP_E2E_LIVE_LIVENESS !== "1") {
      await page.route((url) => url.pathname === DEFAULT_VISION_ESM_URL, (route) => route.abort());
    }

    const savedPath = await recordAndDownloadClip(page, testInfo, "phone-portrait.mp4");
    const bytes = await readFile(savedPath);
    const dims = readMp4VideoDimensions(bytes);
    expect(dims, "MP4 must contain a video track").not.toBeNull();
    expect(dims!.height, `Expected upright portrait MP4, got ${dims!.width}x${dims!.height}`).toBeGreaterThan(
      dims!.width,
    );
    // 3:4 portrait aspect ratio (no stretching or sideways rotation)
    const aspect = dims!.width / dims!.height;
    expect(aspect).toBeGreaterThan(0.5);
    expect(aspect).toBeLessThan(0.85);

    await page.goto("/check");
    await page.locator('input[type="file"]').setInputFiles(savedPath);
    const verdict = page.getByTestId("verdict");
    await expect(verdict).toBeVisible({ timeout: 20_000 });
    await expect(verdict).toHaveAttribute("data-kind", "verified");
    await expect(verdict.getByRole("heading", { name: /Verified/ })).toBeVisible();
    expect(monitor.externalRequests, "No off-domain requests allowed").toEqual([]);
  } finally {
    await context.close();
  }
});
