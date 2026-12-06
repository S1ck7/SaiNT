import { expect, test } from "@playwright/test";
import { assertBackendInvisible } from "./backendInvisible";
import { installStepTracker, readStepTrace } from "./fakeMedia";
import { attachOfflineMonitor } from "./offlineGuard";

test("guided CAPTCHA on /: fake camera hits face-guide timeout with Try again and keeps sign-up blocked", async ({
  page,
}, testInfo) => {
  const monitor = await attachOfflineMonitor(page);
  await installStepTracker(page);

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await assertBackendInvisible(page, "/ (initial)");

  // Fill in all account fields — Submit must remain disabled before human verification
  await page.getByLabel("Name").fill("Alex Rivera");
  await page.getByLabel("Email").fill("alex@example.com");
  await page.getByLabel("Password").fill("correct-horse-battery");

  const submitButton = page.getByRole("button", { name: "Create account" });
  await expect(submitButton).toBeDisabled();

  // Open the guided CAPTCHA modal
  await page.getByTestId("human-check-box").click();
  const dialog = page.getByRole("dialog", { name: "Quick human check" });
  await expect(dialog).toBeVisible();

  // Step 1: one combined screen + sound check (bright grey .y4m + 2637 Hz tone .wav both pass).
  // It can pass in about a second, so its view is not asserted (texts: steps.test.ts); the step order is (trace below).

  // Step 2: Face guide (no confirmation screens in between) (no real face in uniform grey .y4m -> stays searching until 20 s timeout)
  await expect(dialog).toHaveAttribute("data-step", "face");
  await expect(dialog.getByTestId("step-dots").first()).toHaveAttribute("aria-label", "Step 2 of 3");
  const faceGuide = dialog.getByTestId("face-guide");
  await expect(faceGuide).toBeVisible();
  await expect(faceGuide).toHaveAttribute("data-status", "searching");
  await assertBackendInvisible(page, "/ (face guide)");
  await page.screenshot({ path: testInfo.outputPath("01-captcha-face-guide.png"), fullPage: true });

  // Wait for the 20 s face-guide timeout -> friendly retry screen with "Try again"
  await expect(dialog).toHaveAttribute("data-step", "retry", { timeout: 30_000 });
  await expect(dialog).toContainText(/couldn't fit your face in the oval/i);
  const tryAgainBtn = dialog.getByRole("button", { name: "Try again" });
  await expect(tryAgainBtn).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Continue without sound" })).toHaveCount(0);
  await assertBackendInvisible(page, "/ (face timeout retry)");
  await page.screenshot({ path: testInfo.outputPath("02-captcha-face-timeout.png"), fullPage: true });

  // session init only happens at the flash step, so zero session/verify/signup calls happened
  expect(monitor.apiRequests.filter((r) => r.pathname === "/api/session/init")).toEqual([]);
  expect(monitor.apiRequests.filter((r) => r.pathname === "/api/captcha/verify")).toEqual([]);
  expect(monitor.apiRequests.filter((r) => r.pathname === "/api/demo/signup")).toEqual([]);

  // "Try again" restarts the face guide step, and desktop never shows the tilt step
  await tryAgainBtn.click();
  await expect(dialog).toHaveAttribute("data-step", "face");
  await assertBackendInvisible(page, "/ (face retry restarted)");

  // Cancel closes the modal and leaves the sign-up form blocked
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(submitButton).toBeDisabled();
  await assertBackendInvisible(page, "/ (after cancel)");

  const trace = await readStepTrace(page);
  expect(trace.steps.filter((s) => s !== "starting").slice(0, 3)).toEqual(["check", "face", "retry"]);
  expect(trace.steps).not.toContain("tilt");

  // offline + privacy guarantees
  expect(monitor.externalRequests, "No off-domain requests allowed").toEqual([]);
  expect(monitor.videoUploadRequests, "CAPTCHA must never upload video bytes").toEqual([]);
});

test("guided CAPTCHA on /: mic blocked checks the screen only", async ({ page }) => {
  const monitor = await attachOfflineMonitor(page);
  await installStepTracker(page);

  // Reject audio in getUserMedia so acquireCaptchaMedia falls back to video-only
  await page.addInitScript(() => {
    const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (constraints?: MediaStreamConstraints) => {
      if (constraints?.audio) {
        return Promise.reject(new DOMException("Microphone blocked", "NotAllowedError"));
      }
      return orig(constraints);
    };
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await assertBackendInvisible(page, "/ (mic blocked initial)");

  await page.getByTestId("human-check-box").click();
  const dialog = page.getByRole("dialog", { name: "Quick human check" });
  await expect(dialog).toBeVisible();

  // Desktop without mic: the check covers the screen only (check -> face -> flash). Light alone passes in
  // ~0.5 s on the bright clip, too fast to assert its view reliably (its texts are covered by steps.test.ts).
  await expect(dialog).toHaveAttribute("data-step", "face");
  await expect(dialog.getByTestId("step-dots").first()).toHaveAttribute("aria-label", "Step 2 of 3");
  await expect(dialog.getByTestId("face-guide")).toBeVisible();
  await expect(dialog.getByTestId("tilt-step")).toHaveCount(0);
  await assertBackendInvisible(page, "/ (mic blocked face)");

  const trace = await readStepTrace(page);
  expect(trace.steps.filter((s) => s !== "starting").slice(0, 2)).toEqual(["check", "face"]);
  expect(trace.steps).not.toContain("tilt");

  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "Create account" })).toBeDisabled();
  expect(monitor.externalRequests).toEqual([]);
  expect(monitor.videoUploadRequests).toEqual([]);
});
