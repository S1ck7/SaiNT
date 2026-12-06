import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { API_ROUTES, type CaptchaVerifyResponse, type SessionInitResponse } from "../packages/schema/index";
import { canonicalJSON, generateDeviceKey, generatePqKey, signHybrid, utf8 } from "../packages/core/index";
import { assertBackendInvisible } from "./backendInvisible";
import { installStepTracker, installSyntheticFaceTracker, readStepTrace } from "./fakeMedia";
import { attachOfflineMonitor, isRemoteTarget } from "./offlineGuard";

const API_CWD = fileURLToPath(new URL("../apps/api", import.meta.url));
const SERVER_SCRIPT = fileURLToPath(new URL("./flaggedApiServer.ts", import.meta.url));

interface FlaggedApiHandle {
  baseUrl: string;
  close(): Promise<void>;
}

/** Spawns a real in-memory @hp/api Fastify instance with explicit CHECK_MOTION / CHECK_ACOUSTIC env vars. */
async function startFlaggedApi(flags: {
  CHECK_MOTION: "off" | "advisory" | "enforce";
  CHECK_ACOUSTIC: "off" | "advisory" | "enforce";
}): Promise<FlaggedApiHandle> {
  const child: ChildProcess =
    process.platform === "win32"
      ? spawn("cmd.exe", ["/d", "/s", "/c", "pnpm.cmd", "exec", "tsx", SERVER_SCRIPT], {
          cwd: API_CWD,
          env: {
            ...process.env,
            CHECK_MOTION: flags.CHECK_MOTION,
            CHECK_ACOUSTIC: flags.CHECK_ACOUSTIC,
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn("pnpm", ["exec", "tsx", SERVER_SCRIPT], {
          cwd: API_CWD,
          env: {
            ...process.env,
            CHECK_MOTION: flags.CHECK_MOTION,
            CHECK_ACOUSTIC: flags.CHECK_ACOUSTIC,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });

  const baseUrl = await new Promise<string>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out starting flagged API. stdout=${stdout} stderr=${stderr}`));
    }, 15_000);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = /FLAGGED_API_READY\s+(http:\/\/[^\s]+)/.exec(stdout);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Flagged API exited early (${code}). stderr=${stderr}`));
    });
  });

  return {
    baseUrl,
    async close() {
      if (child.exitCode !== null) return;
      if (process.platform === "win32" && child.pid) {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        child.kill("SIGTERM");
      }
      await new Promise((r) => setTimeout(r, 150));
    },
  };
}

/** Sends a real hybrid-signed valid-3D-liveness CAPTCHA verify request with chosen sensor extensions. */
async function postValidLivenessVerify(
  baseUrl: string,
  extensions?: Record<string, unknown>,
): Promise<CaptchaVerifyResponse> {
  const key = await generateDeviceKey();
  const pq = generatePqKey();

  const initRes = await fetch(`${baseUrl}${API_ROUTES.sessionInit}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      purpose: "gate",
      capture_mode: "web_desktop",
      device_pub_key: key.publicKeyB64,
      pq_pub_key: pq.publicKeyB64,
    }),
  });
  expect(initRes.status).toBe(200);
  const session = (await initRes.json()) as SessionInitResponse;

  const flashStates = session.flash_schedule.map((s) => s.polarity);
  const left = flashStates.map((s) =>
    s === "neutral" ? 0 : s === "left_red_right_cyan" ? 0.06 : -0.06,
  );
  const right = left.map((v) => (v === 0 ? 0 : -v));

  const unsigned =
    extensions !== undefined
      ? {
          session_id: session.session_id,
          liveness: {
            flash_states: flashStates,
            left_cheek_rb_delta: left,
            right_cheek_rb_delta: right,
            chromatic_correlation: 0.96,
            face_detected: true,
          },
          summary: {
            passed: true,
            preset: "indoor" as const,
            threshold: 0.55,
            chromatic_r: 0.96,
            depth_confidence: 0.9,
            sensor_fusion_present: false,
            hardware_attested: false,
          },
          extensions,
        }
      : {
          session_id: session.session_id,
          liveness: {
            flash_states: flashStates,
            left_cheek_rb_delta: left,
            right_cheek_rb_delta: right,
            chromatic_correlation: 0.96,
            face_detected: true,
          },
          summary: {
            passed: true,
            preset: "indoor" as const,
            threshold: 0.55,
            chromatic_r: 0.96,
            depth_confidence: 0.9,
            sensor_fusion_present: false,
            hardware_attested: false,
          },
        };

  const sig = await signHybrid(utf8(canonicalJSON(unsigned)), { ed25519: key.privateKey, pq });
  const verifyRes = await fetch(`${baseUrl}${API_ROUTES.captchaVerify}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...unsigned, ...sig }),
  });
  expect(verifyRes.status).toBe(200);
  return (await verifyRes.json()) as CaptchaVerifyResponse;
}

/** Proxies browser `/api/*` requests to a specific local flagged API server while keeping localhost offline guard. */
async function routeApiTo(page: Page, targetBaseUrl: string) {
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const targetUrl = `${targetBaseUrl}${url.pathname}${url.search}`;
    const res = await fetch(targetUrl, {
      method: req.method(),
      headers: { "content-type": req.headers()["content-type"] ?? "application/json" },
      body: req.method() === "GET" || req.method() === "HEAD" ? undefined : req.postData() ?? undefined,
    });
    const text = await res.text();
    await route.fulfill({
      status: res.status,
      contentType: res.headers.get("content-type") ?? "application/json",
      body: text,
    });
  });
}

test("CHECK_MOTION & CHECK_ACOUSTIC enforce vs off: fake camera rejected, denied sensors never fail (D-023)", async ({
  page,
}) => {
  test.skip(isRemoteTarget(), "Spawns local flagged API instances; runs in local pnpm e2e only");
  const enforceApi = await startFlaggedApi({ CHECK_MOTION: "enforce", CHECK_ACOUSTIC: "enforce" });
  const offApi = await startFlaggedApi({ CHECK_MOTION: "off", CHECK_ACOUSTIC: "off" });

  try {
    // 1. D-023 server contract under enforce: missing or denied sensors NEVER fail a real human
    const missingSensorsEnforce = await postValidLivenessVerify(enforceApi.baseUrl);
    expect(missingSensorsEnforce.ok).toBe(true);

    const deniedMotionEnforce = await postValidLivenessVerify(enforceApi.baseUrl, {
      motion: {
        v: 1,
        sensor: "denied",
        bin_ms: 100,
        rate_beta: Array(30).fill(0),
        rate_gamma: Array(30).fill(0),
        face_x: Array(30).fill(0.5),
        face_y: Array(30).fill(0.5),
      },
    });
    expect(deniedMotionEnforce.ok).toBe(true);

    // 2. Under enforce, active spoofed motion (gyro moves, face frozen) or bad acoustic (0/6 tones) ARE rejected
    const badMotionExt = {
      motion: {
        v: 1,
        sensor: "ok",
        bin_ms: 100,
        rate_beta: Array.from({ length: 30 }, (_, i) => Math.round(35 * Math.sin(i * 0.4) * 10) / 10),
        rate_gamma: Array(30).fill(0),
        face_x: Array(30).fill(0.5),
        face_y: Array(30).fill(0.5),
      },
    };
    const badAcousticExt = {
      acoustic: {
        slot_scores: Array.from({ length: 6 }, () => [0, 0, 0, 0, 0, 0]),
        symbol_scores: [0, 0, 0, 0, 0, 0],
        delay_ms: 0,
        echo_energy: 0,
        echo_snr: 0,
        sample_rate: 48_000,
      },
    };

    expect(await postValidLivenessVerify(enforceApi.baseUrl, badMotionExt)).toEqual({
      ok: false,
      reason: "Liveness check failed",
    });
    expect(await postValidLivenessVerify(enforceApi.baseUrl, badAcousticExt)).toEqual({
      ok: false,
      reason: "Acoustic check failed",
    });

    // 3. Under off, the exact same bad motion and bad acoustic extensions pass
    expect((await postValidLivenessVerify(offApi.baseUrl, badMotionExt)).ok).toBe(true);
    expect((await postValidLivenessVerify(offApi.baseUrl, badAcousticExt)).ok).toBe(true);

    // 4. Browser E2E on /?e2e=face-ok with sensors denied (no DeviceMotion API, mic blocked) against
    //    enforceApi and offApi: screen-only check, skips tilt, runs flash, fake camera rejected for liveness,
    //    zero backend details visible.
    const monitor = await attachOfflineMonitor(page);
    await installStepTracker(page);
    await page.addInitScript(() => {
      Object.defineProperty(window, "DeviceMotionEvent", { value: undefined, configurable: true });
      const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = (constraints?: MediaStreamConstraints) => {
        if (constraints?.audio) {
          return Promise.reject(new DOMException("Mic denied", "NotAllowedError"));
        }
        return orig(constraints);
      };
    });

    for (const [label, target] of [
      ["enforce", enforceApi.baseUrl],
      ["off", offApi.baseUrl],
    ] as const) {
      await routeApiTo(page, target);
      const verifyResponsePromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/captcha/verify" && res.request().method() === "POST",
      );

      await page.goto("/?e2e=face-ok");
      await page.getByTestId("human-check-box").click();
      const dialog = page.getByRole("dialog", { name: "Quick human check" });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAttribute("data-step", "flash", { timeout: 15_000 });
      await assertBackendInvisible(page, `/ (${label} flash, sensors denied)`);
      await expect(dialog).toBeHidden({ timeout: 20_000 });

      const verifyRes = await verifyResponsePromise;
      const body = (await verifyRes.json()) as CaptchaVerifyResponse;
      expect(body).toEqual({ ok: false, reason: "Liveness check failed" });

      await expect(page.getByRole("alert")).toContainText(/try again/i);
      await expect(page.getByRole("button", { name: "Create account" })).toBeDisabled();
      await assertBackendInvisible(page, `/ (${label}, sensors denied)`);

      const trace = await readStepTrace(page);
      expect(trace.steps).toContain("check");
      expect(trace.steps).not.toContain("tilt");

      await page.unroute("**/api/**");
    }

    expect(monitor.externalRequests).toEqual([]);
  } finally {
    await enforceApi.close();
    await offApi.close();
  }
});

test("desktop guided CAPTCHA never shows the tilt step and sends no extensions.motion", async ({
  page,
}) => {
  const monitor = await attachOfflineMonitor(page);
  await installStepTracker(page);

  const remote = isRemoteTarget();
  if (remote) {
    await installSyntheticFaceTracker(page, "still");
  }

  let verifyPayload: { extensions?: { motion?: unknown; acoustic?: unknown } } | null = null;
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/captcha/verify") {
      try {
        verifyPayload = JSON.parse(req.postData() ?? "null") as {
          extensions?: { motion?: unknown; acoustic?: unknown };
        };
      } catch {
        verifyPayload = null;
      }
    }
  });

  await page.goto(remote ? "/" : "/?e2e=face-ok");
  await page.getByTestId("human-check-box").click();
  const dialog = page.getByRole("dialog", { name: "Quick human check" });
  await expect(dialog).toBeVisible();

  // one combined screen + sound check (passes in about a second, order asserted by the trace), then the face guide
  await expect(dialog).toHaveAttribute("data-step", "face");
  await assertBackendInvisible(page, "desktop / (face)");

  // Desktop skips tilt and goes directly from face -> flash
  await expect(dialog).toHaveAttribute("data-step", "flash", { timeout: 15_000 });
  await expect(dialog.getByTestId("tilt-step")).toHaveCount(0);
  await expect(dialog.getByText(/tilt your phone/i)).toHaveCount(0);
  await assertBackendInvisible(page, "desktop / (flash)");

  await expect(dialog).toBeHidden({ timeout: 20_000 });
  await expect(page.getByRole("alert")).toContainText(/try again/i);
  await assertBackendInvisible(page, "desktop / (after failed check)");

  const trace = await readStepTrace(page);
  expect(trace.steps.filter((s) => s !== "starting").slice(0, 3)).toEqual(["check", "face", "flash"]);
  expect(trace.steps).not.toContain("tilt");

  expect(verifyPayload).not.toBeNull();
  expect(verifyPayload!.extensions?.motion).toBeUndefined();
  expect(verifyPayload!.extensions?.acoustic).toBeDefined();
  expect(monitor.externalRequests).toEqual([]);
  expect(monitor.videoUploadRequests).toEqual([]);
});
