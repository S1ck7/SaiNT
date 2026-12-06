import {
  API_ROUTES,
  GATE_TOKEN_TTL_S,
  type CaptchaVerifyResponse,
  type SessionInitResponse,
} from "@hp/schema";
import { canonicalJSON, generateDeviceKey, generatePqKey, signHybrid, utf8 } from "@hp/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../server";

async function mintValidGateToken(app: ReturnType<typeof buildServer>) {
  const key = await generateDeviceKey();
  const pq = generatePqKey();
  const initRes = await app.inject({
    method: "POST",
    url: API_ROUTES.sessionInit,
    payload: {
      purpose: "gate",
      capture_mode: "web_desktop",
      device_pub_key: key.publicKeyB64,
      pq_pub_key: pq.publicKeyB64,
    },
  });
  expect(initRes.statusCode).toBe(200);
  const session = initRes.json<SessionInitResponse>();
  const flashStates = session.flash_schedule.map((s) => s.polarity);
  const left = flashStates.map((s) =>
    s === "neutral" ? 0 : s === "left_red_right_cyan" ? 0.06 : -0.06,
  );
  const right = left.map((v) => (v === 0 ? 0 : -v));
  const unsigned = {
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
  const verifyRes = await app.inject({
    method: "POST",
    url: API_ROUTES.captchaVerify,
    payload: { ...unsigned, ...sig },
  });
  expect(verifyRes.statusCode).toBe(200);
  const result = verifyRes.json<CaptchaVerifyResponse>();
  if (!result.ok) throw new Error(result.reason);
  return result;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("POST /api/demo/signup", () => {
  it("accepts a valid human verification token once, then rejects replay and invalid tokens", async () => {
    const app = buildServer();
    try {
      // 1. Invalid token rejected with 401 "Verification expired"
      const badRes = await app.inject({
        method: "POST",
        url: "/api/demo/signup",
        payload: {
          name: "Ada Lovelace",
          email: "ada@example.com",
          password: "correct-horse-battery",
          captcha_token: "not.a.validtoken12345",
        },
      });
      expect(badRes.statusCode).toBe(401);
      expect(badRes.json()).toEqual({ error: "Verification expired" });

      // 2. Valid token from gate verify succeeds
      const verified = await mintValidGateToken(app);
      const okRes = await app.inject({
        method: "POST",
        url: "/api/demo/signup",
        payload: {
          name: "Ada Lovelace",
          email: "Ada@Example.com",
          password: "correct-horse-battery",
          captcha_token: verified.token,
        },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toMatchObject({
        ok: true,
        account: {
          name: "Ada Lovelace",
          email: "ada@example.com",
        },
      });
      // Password must never be echoed back
      expect(okRes.body).not.toContain("correct-horse-battery");

      // 3. Replaying the same spent token is rejected
      const replayRes = await app.inject({
        method: "POST",
        url: "/api/demo/signup",
        payload: {
          name: "Ada Lovelace",
          email: "ada2@example.com",
          password: "correct-horse-battery",
          captcha_token: verified.token,
        },
      });
      expect(replayRes.statusCode).toBe(401);
      expect(replayRes.json()).toEqual({ error: "Verification expired" });
    } finally {
      await app.close();
    }
  });

  it("rejects an expired verification token after GATE_TOKEN_TTL_S", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const app = buildServer();
    try {
      const verified = await mintValidGateToken(app);
      vi.setSystemTime(Date.now() + (GATE_TOKEN_TTL_S + 1) * 1000);

      const expiredRes = await app.inject({
        method: "POST",
        url: "/api/demo/signup",
        payload: {
          name: "Grace Hopper",
          email: "grace@example.com",
          password: "compiler-queen-1952",
          captcha_token: verified.token,
        },
      });
      expect(expiredRes.statusCode).toBe(401);
      expect(expiredRes.json()).toEqual({ error: "Verification expired" });
    } finally {
      await app.close();
    }
  });

  it("validates form fields before consuming the verification token", async () => {
    const app = buildServer();
    try {
      const verified = await mintValidGateToken(app);
      const badEmail = await app.inject({
        method: "POST",
        url: "/api/demo/signup",
        payload: {
          name: "Alan Turing",
          email: "not-an-email",
          password: "enigma-breaker-42",
          captcha_token: verified.token,
        },
      });
      expect(badEmail.statusCode).toBe(400);

      // Token should still work once email is fixed
      const fixed = await app.inject({
        method: "POST",
        url: "/api/demo/signup",
        payload: {
          name: "Alan Turing",
          email: "alan@example.com",
          password: "enigma-breaker-42",
          captcha_token: verified.token,
        },
      });
      expect(fixed.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
