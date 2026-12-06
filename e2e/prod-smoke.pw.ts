import { expect, test } from "@playwright/test";
import { assertBackendInvisible } from "./backendInvisible";
import { attachOfflineMonitor, getConfiguredBaseUrl, isRemoteTarget } from "./offlineGuard";

test("production HTTPS, CSP/security headers, 404 on /dev/* & /api/tamper/*, and single-domain isolation", async ({
  page,
  request,
}) => {
  test.skip(!isRemoteTarget(), "Production-only smoke check (run via pnpm e2e:prod)");

  const baseUrl = getConfiguredBaseUrl();
  const parsedBase = new URL(baseUrl);
  expect(parsedBase.protocol, "Production BASE_URL must use HTTPS").toBe("https:");

  // 1. HTTP redirects to HTTPS
  const httpRes = await request.get(`http://${parsedBase.host}/`, { maxRedirects: 0 });
  expect([301, 302, 307, 308]).toContain(httpRes.status());
  expect(httpRes.headers()["location"] ?? "").toMatch(new RegExp(`^https://${parsedBase.host.replace(/\./g, "\\.")}`));

  // 2. Product pages & health return 200 with CSP + HSTS + nosniff
  for (const path of ["/", "/record", "/check"]) {
    const res = await request.get(path);
    expect(res.status(), `Expected 200 on ${path}`).toBe(200);
    const headers = res.headers();
    expect(headers["content-security-policy"], `Missing CSP header on ${path}`).toBeTruthy();
    expect(headers["strict-transport-security"], `Missing HSTS header on ${path}`).toBeTruthy();
    expect(headers["x-content-type-options"], `Missing nosniff header on ${path}`).toBe("nosniff");
  }

  const healthRes = await request.get("/api/health");
  expect(healthRes.status()).toBe(200);
  expect(await healthRes.json()).toEqual({ ok: true });

  // 3. Dev-only routes and tamper API must return 404 in production (D-018 #5 / D-024 / T50)
  for (const devPath of ["/dev/verify", "/dev/tamper", "/dev/capture", "/dev/steps"]) {
    const res = await request.get(devPath);
    expect(res.status(), `Expected 404 on ${devPath}`).toBe(404);
  }

  for (const attack of ["swap-audio", "modify-frame", "splice-cut", "tiktok-reencode"]) {
    const res = await request.post(`/api/tamper/${attack}`, {
      headers: { "content-type": "application/octet-stream" },
      data: Buffer.from([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]),
    });
    expect(res.status(), `Expected 404 on POST /api/tamper/${attack}`).toBe(404);
  }

  // 4. Live browser render on all 3 product routes: privacy footer, zero backend leaks, zero off-domain requests
  const monitor = await attachOfflineMonitor(page);

  for (const path of ["/", "/record", "/check"]) {
    await page.goto(path, { waitUntil: "networkidle" });
    await expect(page.getByText("Your video never leaves your device.")).toBeVisible();
    await assertBackendInvisible(page, `prod ${path}`);
  }

  expect(monitor.externalRequests, "No request may leave the production domain").toEqual([]);
});
