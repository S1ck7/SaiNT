import { devices, expect, test, type Page } from "@playwright/test";
import { scoreMotion, type MotionTelemetry } from "../packages/liveness/src/motion";
import { assertBackendInvisible } from "./backendInvisible";
import {
  fakeMediaChromiumArgs,
  installStepTracker,
  installSyntheticFaceTracker,
  readStepTrace,
} from "./fakeMedia";
import { attachOfflineMonitor, isRemoteTarget } from "./offlineGuard";

const pixel7 = devices["Pixel 7"];

test.use({
  ...pixel7,
  channel: "chromium",
  permissions: ["camera", "microphone"],
  launchOptions: {
    args: fakeMediaChromiumArgs(),
  },
});

interface VerifyRequestBody {
  session_id?: string;
  signature?: string;
  pq_signature?: string;
  extensions?: {
    motion?: MotionTelemetry;
    acoustic?: {
      slot_scores?: number[][];
      symbol_scores?: number[];
      delay_ms?: number;
      echo_energy?: number;
      echo_snr?: number;
    };
  };
}

/**
 * Injects synthetic 50 Hz `DeviceMotionEvent` rotationRate samples (0.5 Hz cosine on both
 * gamma & beta) and stubs iOS/Chromium `DeviceMotionEvent.requestPermission` to `"granted"`.
 * Synchronized to `performance.now() / 1000` so `"tilt-correlated"` landmarks match with r > 0.95.
 */
async function mockDeviceMotion(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (typeof window.DeviceMotionEvent !== "undefined") {
      Object.defineProperty(window.DeviceMotionEvent, "requestPermission", {
        value: () => Promise.resolve("granted"),
        configurable: true,
      });
    }
    window.setInterval(() => {
      const tSec = performance.now() / 1000;
      const omega = Math.PI; // 0.5 Hz
      const beta = 25 * Math.cos(omega * tSec);
      const gamma = 35 * Math.cos(omega * tSec);
      const evt = new Event("devicemotion");
      Object.defineProperty(evt, "rotationRate", {
        value: { alpha: 0, beta, gamma },
        enumerable: true,
      });
      window.dispatchEvent(evt);
    }, 20);
  });
}

test("mobile phone flow: passing tilt shows animation + countdown and moves on early", async ({
  page,
}, testInfo) => {
  const monitor = await attachOfflineMonitor(page);
  await installStepTracker(page);
  // Correlated moving face landmarks allow testing the real scoreMotion early-pass path
  await installSyntheticFaceTracker(page, "tilt-correlated");
  await mockDeviceMotion(page);

  let verifyPayload: VerifyRequestBody | null = null;
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/captcha/verify") {
      try {
        verifyPayload = JSON.parse(req.postData() ?? "null") as VerifyRequestBody;
      } catch {
        verifyPayload = null;
      }
    }
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await assertBackendInvisible(page, "mobile / (passing tilt initial)");

  // Sign-up page must fit a 412px phone viewport without horizontal overflow
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(2);

  await page.getByTestId("human-check-box").tap();
  const dialog = page.getByRole("dialog", { name: "Quick human check" });
  await expect(dialog).toBeVisible();

  // Check (screen + sound together) -> Tilt -> Face -> Flash. The check can pass in about a second,
  // so only the step order is asserted for it (trace below).

  // Tilt step: animation (.hp-phone-tilt) + countdown ring appear on attempt 1, camera preview kept with a hint
  await expect(dialog).toHaveAttribute("data-step", "tilt");
  const tiltEnteredAt = Date.now();
  const tiltStep = dialog.getByTestId("tilt-step");
  await expect(tiltStep).toBeVisible();
  await expect(tiltStep).toHaveAttribute("data-attempt", "1");
  await expect(dialog.getByTestId("step-dots").first()).toHaveAttribute("aria-label", "Step 2 of 4");
  await expect(tiltStep.locator(".hp-phone-tilt")).toBeVisible();
  await expect(tiltStep.getByText(/^\d+s$/)).toBeVisible();
  await expect(dialog.getByTestId("face-guide")).toHaveCount(0); // no face oval while tilting (user request)
  await assertBackendInvisible(page, "mobile / (tilt step attempt 1)");
  await page.screenshot({ path: testInfo.outputPath("01-mobile-tilt-passing.png"), fullPage: true });

  // Passing tilt moves on EARLY (well before the 10 s countdown expires) to the face guide
  await expect(dialog).toHaveAttribute("data-step", "face", { timeout: 9_000 });
  const tiltElapsedMs = Date.now() - tiltEnteredAt;
  expect(tiltElapsedMs, "Passing tilt should advance early before 10 s timeout").toBeLessThan(8_500);
  await assertBackendInvisible(page, "mobile / (face step after early tilt)");

  // Still synthetic face sits inside the bigger D-030 oval -> flash
  await expect(dialog).toHaveAttribute("data-step", "flash", { timeout: 10_000 });
  await assertBackendInvisible(page, "mobile / (flash step)");

  // Flash + submit completes; uniform grey .y4m still fails server 3D light liveness -> try again
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  await expect(page.getByRole("alert")).toContainText(/try again/i);
  await expect(page.getByRole("button", { name: "Create account" })).toBeDisabled();
  await assertBackendInvisible(page, "mobile / (after passing tilt)");

  const trace = await readStepTrace(page);
  expect(trace.tiltAttempts).toEqual([1]);
  expect(trace.tiltPassedSeen).toBe(true);
  expect(trace.steps.filter((s) => s !== "starting").slice(0, 4)).toEqual(["check", "tilt", "face", "flash"]);

  // Verify signed hybrid PQ request carried passing motion telemetry + acoustic telemetry
  expect(verifyPayload).not.toBeNull();
  expect(typeof verifyPayload!.signature).toBe("string");
  expect(typeof verifyPayload!.pq_signature).toBe("string");

  const motion = verifyPayload!.extensions?.motion;
  expect(motion).toBeDefined();
  expect(motion!.v).toBe(1);
  expect(motion!.sensor).toBe("ok");
  expect(motion!.bin_ms).toBe(100);
  expect(motion!.rate_beta).toHaveLength(30);
  expect(motion!.rate_gamma).toHaveLength(30);
  expect(scoreMotion(motion!).passed, "Sent tilt window must pass server scoreMotion").toBe(true);

  const acoustic = verifyPayload!.extensions?.acoustic;
  expect(acoustic).toBeDefined();
  expect(acoustic!.slot_scores).toHaveLength(6);
  expect(acoustic!.symbol_scores).toHaveLength(6);
  expect(typeof acoustic!.delay_ms).toBe("number");
  expect(typeof acoustic!.echo_energy).toBe("number");

  expect(monitor.externalRequests, "No off-domain requests allowed").toEqual([]);
  expect(monitor.videoUploadRequests, "No video/audio binary uploads allowed").toEqual([]);
});

test("mobile phone flow: failing tilt retries once (attempt 2) then continues to flash", async ({
  page,
}, testInfo) => {
  const monitor = await attachOfflineMonitor(page);
  await installStepTracker(page);
  await mockDeviceMotion(page);

  // Locally, exercise T49's dev-only `?e2e=face-ok` hook with real MediaPipe (no face -> tilt fails).
  // Against prod (where `?e2e=face-ok` is stripped), use stationary landmarks (motion_without_face -> tilt fails).
  const remote = isRemoteTarget();
  if (remote) {
    await installSyntheticFaceTracker(page, "still");
  }

  let verifyPayload: VerifyRequestBody | null = null;
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/captcha/verify") {
      try {
        verifyPayload = JSON.parse(req.postData() ?? "null") as VerifyRequestBody;
      } catch {
        verifyPayload = null;
      }
    }
  });

  await page.goto(remote ? "/" : "/?e2e=face-ok");
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await page.getByTestId("human-check-box").tap();

  const dialog = page.getByRole("dialog", { name: "Quick human check" });
  await expect(dialog).toBeVisible();

  // Attempt 1 of tilt
  await expect(dialog).toHaveAttribute("data-step", "tilt");
  const tiltStep = dialog.getByTestId("tilt-step");
  await expect(tiltStep).toHaveAttribute("data-attempt", "1");
  await expect(tiltStep).toContainText("Tilt your phone");
  await assertBackendInvisible(page, "mobile / (failing tilt attempt 1)");

  // After 10 s with uncorrelated/missing face motion, retries ONCE on attempt 2
  await expect(tiltStep).toHaveAttribute("data-attempt", "2", { timeout: 15_000 });
  await expect(tiltStep).toContainText("One more tilt");
  await assertBackendInvisible(page, "mobile / (failing tilt attempt 2)");
  await page.screenshot({ path: testInfo.outputPath("02-mobile-tilt-retry.png"), fullPage: true });

  // After the second 10 s attempt, continues anyway (advisory per D-027/D-028): face guide, then flash
  await expect(dialog).toHaveAttribute("data-step", "face", { timeout: 15_000 });
  await expect(dialog).toHaveAttribute("data-step", "flash", { timeout: 10_000 });
  await assertBackendInvisible(page, "mobile / (flash after tilt retry)");

  await expect(dialog).toBeHidden({ timeout: 20_000 });
  await expect(page.getByRole("alert")).toContainText(/try again/i);
  await expect(page.getByRole("button", { name: "Create account" })).toBeDisabled();
  await assertBackendInvisible(page, "mobile / (after failing tilt)");

  const trace = await readStepTrace(page);
  expect(trace.tiltAttempts).toEqual([1, 2]);
  expect(trace.tiltPassedSeen).toBe(false);

  expect(verifyPayload).not.toBeNull();
  const motion = verifyPayload!.extensions?.motion;
  expect(motion).toBeDefined();
  expect(motion!.sensor).toBe("ok");
  expect(motion!.rate_beta).toHaveLength(30);
  expect(motion!.rate_beta.some((v) => Math.abs(v) > 1)).toBe(true);
  expect(scoreMotion(motion!).passed).toBe(false);

  expect(verifyPayload!.extensions?.acoustic).toBeDefined();
  expect(monitor.externalRequests).toEqual([]);
  expect(monitor.videoUploadRequests).toEqual([]);
});

test("mobile flow with sensors denied (no DeviceMotion API, mic blocked) checks the screen only and skips tilt", async ({
  page,
}) => {
  const monitor = await attachOfflineMonitor(page);
  await installStepTracker(page);

  const remote = isRemoteTarget();
  if (remote) {
    await installSyntheticFaceTracker(page, "still");
  }

  // Remove DeviceMotionEvent and deny microphone in getUserMedia (camera still granted)
  await page.addInitScript(() => {
    Object.defineProperty(window, "DeviceMotionEvent", {
      value: undefined,
      configurable: true,
    });
    const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (constraints?: MediaStreamConstraints) => {
      if (constraints?.audio) {
        return Promise.reject(new DOMException("Microphone denied", "NotAllowedError"));
      }
      return orig(constraints);
    };
  });

  let verifyPayload: VerifyRequestBody | null = null;
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/captcha/verify") {
      try {
        verifyPayload = JSON.parse(req.postData() ?? "null") as VerifyRequestBody;
      } catch {
        verifyPayload = null;
      }
    }
  });

  await page.goto(remote ? "/" : "/?e2e=face-ok");
  await page.getByTestId("human-check-box").tap();
  const dialog = page.getByRole("dialog", { name: "Quick human check" });
  await expect(dialog).toBeVisible();

  await expect(dialog).toHaveAttribute("data-step", "flash", { timeout: 15_000 });
  await assertBackendInvisible(page, "mobile / (sensors denied flash)");

  await expect(dialog).toBeHidden({ timeout: 20_000 });
  await expect(page.getByRole("alert")).toContainText(/try again/i);
  await expect(page.getByRole("button", { name: "Create account" })).toBeDisabled();
  await assertBackendInvisible(page, "mobile / (sensors denied after fail)");

  const trace = await readStepTrace(page);
  expect(trace.steps.filter((s) => s !== "starting").slice(0, 3)).toEqual(["check", "face", "flash"]);

  expect(verifyPayload).not.toBeNull();
  expect(verifyPayload!.extensions?.motion).toBeUndefined();
  expect(verifyPayload!.extensions?.acoustic).toBeUndefined();
  expect(monitor.externalRequests).toEqual([]);
  expect(monitor.videoUploadRequests).toEqual([]);
});
