import { API_ROUTES } from "@hp/schema";
import { expect, test, vi } from "vitest";
import { buildServer } from "./server";

test("the API reports healthy at /api/health", async () => {
  const app = buildServer();

  try {
    const response = await app.inject({ method: "GET", url: "/api/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
  } finally {
    await app.close();
  }
});

test("production requires the deployment signing secret", () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("JWT_SECRET", "");
  vi.stubEnv("GATE_JWT_SECRET", "test-legacy-default");
  try {
    expect(() => buildServer()).toThrow("JWT_SECRET is required in production");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("production disables tamper and keeps per-client limits behind the local proxy", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("JWT_SECRET", "test-production-secret");
  const app = buildServer({ rateLimitMax: 1 });
  try {
    const tamper = await app.inject({ method: "POST", url: API_ROUTES.tamper("swap-audio") });
    expect(tamper.statusCode).toBe(404);
    const init = (address: string) => app.inject({
      method: "POST",
      url: API_ROUTES.sessionInit,
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": address },
      payload: {
        purpose: "gate",
        capture_mode: "web_desktop",
        device_pub_key: Buffer.alloc(32).toString("base64"),
      },
    });
    expect((await init("203.0.113.1")).statusCode).toBe(200);
    expect((await init("203.0.113.1")).statusCode).toBe(429);
    expect((await init("203.0.113.2")).statusCode).toBe(200);
  } finally {
    await app.close();
    vi.unstubAllEnvs();
  }
});

test("every public route is rate limited (T44)", async () => {
  const app = buildServer({ rateLimitMax: 1 });
  try {
    const hits = [
      { method: "POST", url: API_ROUTES.sessionFinalize, payload: {} },
      { method: "GET", url: API_ROUTES.proof("sess-unknown") },
      { method: "POST", url: API_ROUTES.lookupSoft, payload: {} },
      { method: "GET", url: "/api/captcha/check" },
      { method: "POST", url: API_ROUTES.captchaVerify, payload: {} },
      { method: "POST", url: API_ROUTES.sessionInit, payload: {} },
      { method: "POST", url: "/api/demo/signup", payload: {} },
    ] as const;
    for (const hit of hits) {
      expect((await app.inject(hit)).statusCode, hit.url).not.toBe(429);
      expect((await app.inject(hit)).statusCode, hit.url).toBe(429);
    }
  } finally {
    await app.close();
  }
});
