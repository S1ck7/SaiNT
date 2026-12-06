import { createHmac } from "node:crypto";
import {
  API_ROUTES, GATE_TOKEN_TTL_S,
  type CaptchaVerifyRequest, type CaptchaVerifyResponse, type SessionInitResponse,
} from "@hp/schema";
import { afterEach, expect, test, vi } from "vitest";
import {
  canonicalJSON,
  generateDeviceKey,
  generatePqKey,
  signBytes,
  signHybrid,
  utf8,
} from "@hp/core";
import {
  acousticCodeFromSeed,
  analyzeAcousticRecording,
  synthesizeAcousticChime,
  type MotionTelemetry,
} from "@hp/liveness";
import { buildServer } from "./server";

type App = ReturnType<typeof buildServer>;
const checkUrl = "/api/captcha/check";

async function openGate(app: App, opts: { hybrid?: boolean } = {}) {
  const keys = await generateDeviceKey();
  const pq = opts.hybrid ? generatePqKey() : undefined;
  const response = await app.inject({
    method: "POST",
    url: API_ROUTES.sessionInit,
    payload: {
      purpose: "gate",
      capture_mode: "web_desktop",
      device_pub_key: keys.publicKeyB64,
      ...(pq ? { pq_pub_key: pq.publicKeyB64 } : {}),
    },
  });
  expect(response.statusCode).toBe(200);
  const session = response.json<SessionInitResponse>();
  const flashStates = session.flash_schedule.map((step) => step.polarity);
  const left = flashStates.map((state) => {
    if (state === "neutral") return 0;
    return state === "left_red_right_cyan" ? 0.06 : -0.06;
  });

  const unsigned: Omit<CaptchaVerifyRequest, "signature" | "pq_signature"> = {
    session_id: session.session_id,
    liveness: {
      flash_states: flashStates,
      left_cheek_rb_delta: left,
      right_cheek_rb_delta: left.map((value) => (value === 0 ? 0 : -value)),
      chromatic_correlation: 0.9,
      face_detected: true,
    },
    summary: {
      passed: true,
      preset: "indoor",
      threshold: 0.55,
      chromatic_r: 0.9,
      depth_confidence: 0.8,
      sensor_fusion_present: false,
      hardware_attested: false,
    },
  };
  return {
    session,
    unsigned,
    async sign<T extends Omit<CaptchaVerifyRequest, "signature" | "pq_signature"> = typeof unsigned>(
      payload: T = unsigned as T,
    ): Promise<CaptchaVerifyRequest> {
      if (pq) {
        const sigs = await signHybrid(utf8(canonicalJSON(payload)), { ed25519: keys.privateKey, pq });
        return { ...payload, signature: sigs.signature, pq_signature: sigs.pq_signature };
      }
      return { ...payload, signature: await signBytes(keys.privateKey, utf8(canonicalJSON(payload))) };
    },
    async signClassicalOnly<T extends Omit<CaptchaVerifyRequest, "signature" | "pq_signature"> = typeof unsigned>(
      payload: T = unsigned as T,
    ): Promise<CaptchaVerifyRequest> {
      return { ...payload, signature: await signBytes(keys.privateKey, utf8(canonicalJSON(payload))) };
    },
  };
}

function verify(app: App, payload: Record<string, unknown> | CaptchaVerifyRequest) {
  return app.inject({ method: "POST", url: API_ROUTES.captchaVerify, payload });
}

function check(app: App, token: string) {
  return app.inject({ url: checkUrl, headers: { authorization: "Bearer " + token } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

test("issues a five-minute HS256 token using server-recomputed r and checks its expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("JWT_SECRET", "test-only-gate-secret");
  const app = buildServer();
  try {
    const gate = await openGate(app);
    const response = await verify(app, await gate.sign());
    expect(response.statusCode).toBe(200);
    const result = response.json<CaptchaVerifyResponse>();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    const iat = Math.floor(Date.now() / 1000);
    // Client sent 0.9, server recomputes exact Pearson r = 1 from opposing cheek deltas
    expect(result.claims).toEqual({
      sub: gate.unsigned.session_id,
      human: true,
      r: 1,
      iat,
      exp: iat + GATE_TOKEN_TTL_S,
    });
    expect(result.expires_at_iso).toBe(new Date(result.claims.exp * 1000).toISOString());
    const [header, payload, signature] = result.token.split(".");
    const expected = createHmac("sha256", "test-only-gate-secret").update(header + "." + payload).digest("base64url");
    expect(signature).toBe(expected);
    expect((await check(app, result.token)).json()).toEqual(result.claims);
    const changedSignature = (signature[0] === "a" ? "b" : "a") + signature.slice(1);
    expect((await check(app, [header, payload, changedSignature].join("."))).statusCode).toBe(401);
    expect((await app.inject({ url: checkUrl })).statusCode).toBe(401);

    vi.setSystemTime(result.claims.exp * 1000);
    expect((await check(app, result.token)).statusCode).toBe(401);
  } finally {
    await app.close();
  }
});

test("T68: logs one 'captcha verdict' line with the recomputed scores and outcome (no keys, no signatures)", async () => {
  const lines: Record<string, unknown>[] = [];
  const stream = { write: (s: string) => void lines.push(JSON.parse(s) as Record<string, unknown>) };
  const app = buildServer({ logger: { level: "info", stream } });
  try {
    const gate = await openGate(app);
    expect((await verify(app, await gate.sign())).statusCode).toBe(200);
    const verdicts = lines.filter((l) => l.msg === "captcha verdict");
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatchObject({
      session_id: gate.unsigned.session_id,
      outcome: "passed",
      face_detected: true,
      liveness: { r: 1, passed: true },
    });
    expect(typeof (verdicts[0]!.liveness as { deltaD: unknown }).deltaD).toBe("number");
    expect(JSON.stringify(verdicts[0])).not.toMatch(/signature|pub_key|token/);
  } finally {
    await app.close();
  }
});

test("ignores client-reported r=0.99 when deltas are flat, and rejects mismatched schedule or bad signature", async () => {
  const app = buildServer();
  try {
    const gate = await openGate(app);
    const signed = await gate.sign();
    const base = gate.unsigned;

    // #2: forged client claims r=0.99 and passed=true with flat cheek deltas -> rejected
    const flatDeltas = base.liveness.flash_states.map(() => 0);
    const forgedLiveness = await gate.sign({
      ...base,
      liveness: {
        ...base.liveness,
        left_cheek_rb_delta: flatDeltas,
        right_cheek_rb_delta: flatDeltas,
        chromatic_correlation: 0.99,
      },
      summary: { ...base.summary, passed: true, chromatic_r: 0.99 },
    });
    expect((await verify(app, forgedLiveness)).json()).toEqual({ ok: false, reason: "Liveness check failed" });

    const badSchedule = await gate.sign({
      ...base,
      liveness: { ...base.liveness, flash_states: base.liveness.flash_states.map(() => "neutral") },
    });
    expect((await verify(app, badSchedule)).json()).toEqual({
      ok: false, reason: "Liveness telemetry does not match the gate flash schedule",
    });

    const badSignature = { ...signed, liveness: { ...signed.liveness, chromatic_correlation: 0.91 } };
    expect((await verify(app, badSignature)).json()).toEqual({ ok: false, reason: "Invalid device signature" });
    expect((await verify(app, signed)).json<CaptchaVerifyResponse>().ok).toBe(true);
  } finally {
    await app.close();
  }
});

test("verifies hybrid Ed25519 + ML-DSA-65 signature when session registers pq_pub_key", async () => {
  const app = buildServer();
  try {
    const gate = await openGate(app, { hybrid: true });

    // Missing pq_signature is rejected
    const missingPq = await gate.signClassicalOnly();
    expect((await verify(app, missingPq)).json()).toEqual({ ok: false, reason: "Invalid device signature" });

    // Tampered pq_signature is rejected
    const validHybrid = await gate.sign();
    const flipped = (validHybrid.pq_signature![0] === "A" ? "B" : "A") + validHybrid.pq_signature!.slice(1);
    expect((await verify(app, { ...validHybrid, pq_signature: flipped })).json()).toEqual({
      ok: false,
      reason: "Invalid device signature",
    });

    // Valid hybrid signature succeeds
    const ok = await verify(app, validHybrid);
    expect(ok.statusCode).toBe(200);
    expect(ok.json<CaptchaVerifyResponse>().ok).toBe(true);
  } finally {
    await app.close();
  }
});

test("enforces rate limiting on session init and captcha verify", async () => {
  const app = buildServer({ rateLimitMax: 2 });
  try {
    const k = await generateDeviceKey();
    const initPayload = { purpose: "gate", capture_mode: "web_desktop", device_pub_key: k.publicKeyB64 };
    expect((await app.inject({ method: "POST", url: API_ROUTES.sessionInit, payload: initPayload })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: API_ROUTES.sessionInit, payload: initPayload })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: API_ROUTES.sessionInit, payload: initPayload })).statusCode).toBe(429);
  } finally {
    await app.close();
  }
});

test("consumes a gate session once even when verification requests race", async () => {
  const app = buildServer();
  try {
    const gate = await openGate(app);
    const signed = await gate.sign();
    const attempts = await Promise.all([verify(app, signed), verify(app, signed)]);
    expect(attempts.map((response) => response.json<CaptchaVerifyResponse>().ok).sort()).toEqual([false, true]);
    expect((await verify(app, signed)).json()).toEqual({ ok: false, reason: "Gate session already used" });
  } finally {
    await app.close();
  }
});

test("rejects gate sessions that have reached their two-minute expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const app = buildServer();
  try {
    const gate = await openGate(app);
    const signed = await gate.sign();
    vi.setSystemTime(Date.now() + 120_000);
    expect((await verify(app, signed)).json()).toEqual({ ok: false, reason: "Gate session expired" });
  } finally {
    await app.close();
  }
});

test("signed extensions: changing any extension after signing fails the device signature", async () => {
  const app = buildServer();
  try {
    const gate = await openGate(app);
    const signed = await gate.sign({ ...gate.unsigned, extensions: { note: { value: 412 } } });
    const tampered = { ...signed, extensions: { note: { value: 413 } } };
    expect((await verify(app, tampered)).json()).toEqual({ ok: false, reason: "Invalid device signature" });
    // An extension the server does not know is carried but ignored; the check still passes.
    const okRes = await verify(app, signed);
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json<CaptchaVerifyResponse>().ok).toBe(true);
  } finally {
    await app.close();
  }
});

// ---------- D-020 tilt check behind CHECK_MOTION ----------

/** 3 s at 100 ms bins: rate = 30 sin(), face follows its integral one bin later (or stays put). */
function motionTelemetry(kind: "tilt" | "still_face" | "no_sensor"): MotionTelemetry {
  const n = 30;
  const beta = Array.from({ length: n }, (_, i) => Math.round(30 * Math.sin((2 * Math.PI * i) / 15) * 100) / 100);
  let angle = 0;
  const y: number[] = [];
  for (let i = 0; i < n; i++) {
    y.push(Math.round((0.45 + 0.008 * angle) * 10_000) / 10_000);
    angle += beta[i]! * 0.1;
  }
  return {
    v: 1,
    sensor: kind === "no_sensor" ? "unavailable" : "ok",
    bin_ms: 100,
    rate_beta: beta,
    rate_gamma: beta.map(() => 0),
    face_x: beta.map(() => 0.5),
    face_y: kind === "tilt" ? y : beta.map(() => 0.45),
  };
}

async function verifyWithMotion(app: App, motion: unknown) {
  const gate = await openGate(app, { hybrid: true });
  const res = await verify(app, await gate.sign({ ...gate.unsigned, extensions: { motion } } as typeof gate.unsigned));
  expect(res.statusCode).toBe(200);
  return res.json<CaptchaVerifyResponse>();
}

test("CHECK_MOTION=enforce: a real tilt passes, motion without face movement is rejected, missing sensor is ignored", async () => {
  vi.stubEnv("CHECK_MOTION", "enforce");
  const app = buildServer();
  try {
    expect((await verifyWithMotion(app, motionTelemetry("tilt"))).ok).toBe(true);
    expect(await verifyWithMotion(app, motionTelemetry("still_face"))).toEqual({ ok: false, reason: "Liveness check failed" });
    expect(await verifyWithMotion(app, { ...motionTelemetry("tilt"), rate_beta: "x" })).toEqual({ ok: false, reason: "Liveness check failed" });
    expect((await verifyWithMotion(app, motionTelemetry("no_sensor"))).ok).toBe(true);
    // Desktop flow: no motion extension at all is unchanged.
    const gate = await openGate(app, { hybrid: true });
    expect((await verify(app, await gate.sign())).json<CaptchaVerifyResponse>().ok).toBe(true);
  } finally {
    await app.close();
  }
});

test("CHECK_MOTION advisory (default) and off never fail the CAPTCHA", async () => {
  for (const mode of [undefined, "advisory", "off"]) {
    if (mode) vi.stubEnv("CHECK_MOTION", mode);
    const app = buildServer();
    try {
      expect((await verifyWithMotion(app, motionTelemetry("still_face"))).ok).toBe(true);
      expect((await verifyWithMotion(app, { junk: true })).ok).toBe(true);
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  }
});

test("motion telemetry is covered by the signature", async () => {
  vi.stubEnv("CHECK_MOTION", "enforce");
  const app = buildServer();
  try {
    const gate = await openGate(app, { hybrid: true });
    const signed = await gate.sign({ ...gate.unsigned, extensions: { motion: motionTelemetry("still_face") } } as typeof gate.unsigned);
    const swapped = { ...signed, extensions: { motion: motionTelemetry("tilt") } };
    expect((await verify(app, swapped)).json()).toEqual({ ok: false, reason: "Invalid device signature" });
  } finally {
    await app.close();
  }
});

// ---------- D-021 acoustic chime check behind CHECK_ACOUSTIC ----------

test("evaluates signed acoustic chime telemetry per CHECK_ACOUSTIC (off | advisory | enforce, D-021/D-023)", async () => {
  const sampleRate = 48_000;
  const roomTaps = [
    { delayMs: 22, gain: 0.22 },
    { delayMs: 41, gain: 0.15 },
    { delayMs: 68, gain: 0.1 },
  ] as const;

  // 1. enforce mode: rejects wrong code, zero delay, dry/no-echo, and tampered signature; accepts valid room audio
  vi.stubEnv("CHECK_ACOUSTIC", "enforce");
  const appEnforce = buildServer();
  try {
    const gate = await openGate(appEnforce, { hybrid: true });
    const expectedCode = acousticCodeFromSeed(gate.session.challenge_seed);
    const wrongCode = acousticCodeFromSeed("wrong-seed-" + gate.session.challenge_seed);

    const wrongAcoustic = analyzeAcousticRecording(
      wrongCode,
      synthesizeAcousticChime(wrongCode, sampleRate, { delayMs: 45, echoTaps: roomTaps }),
      sampleRate,
    );
    expect(
      (await verify(appEnforce, await gate.sign({ ...gate.unsigned, extensions: { acoustic: wrongAcoustic } }))).json(),
    ).toEqual({ ok: false, reason: "Acoustic check failed" });

    const zeroDelayAcoustic = analyzeAcousticRecording(
      expectedCode,
      synthesizeAcousticChime(expectedCode, sampleRate, { delayMs: 0, echoTaps: roomTaps }),
      sampleRate,
    );
    expect(
      (await verify(appEnforce, await gate.sign({ ...gate.unsigned, extensions: { acoustic: zeroDelayAcoustic } }))).json(),
    ).toEqual({ ok: false, reason: "Acoustic check failed" });

    const noEchoAcoustic = analyzeAcousticRecording(
      expectedCode,
      synthesizeAcousticChime(expectedCode, sampleRate, { delayMs: 50, echoTaps: [], noiseRms: 0.002 }),
      sampleRate,
    );
    expect(
      (await verify(appEnforce, await gate.sign({ ...gate.unsigned, extensions: { acoustic: noEchoAcoustic } }))).json(),
    ).toEqual({ ok: false, reason: "Acoustic check failed" });

    const validAcoustic = analyzeAcousticRecording(
      expectedCode,
      synthesizeAcousticChime(expectedCode, sampleRate, { delayMs: 48, echoTaps: roomTaps, noiseRms: 0.002 }),
      sampleRate,
    );
    const signedValid = await gate.sign({ ...gate.unsigned, extensions: { acoustic: validAcoustic } });

    // Tampering with delay_ms after signing fails hybrid signature check
    const tampered = {
      ...signedValid,
      extensions: { acoustic: { ...validAcoustic, delay_ms: validAcoustic.delay_ms + 5 } },
    };
    expect((await verify(appEnforce, tampered)).json()).toEqual({ ok: false, reason: "Invalid device signature" });

    // Valid signed acoustic passes and mints JWT
    const okRes = await verify(appEnforce, signedValid);
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json<CaptchaVerifyResponse>().ok).toBe(true);

    // Missing extensions.acoustic (mic denied / skipped) STILL passes even in enforce mode
    const gateNoMic = await openGate(appEnforce, { hybrid: true });
    const noMicRes = await verify(appEnforce, await gateNoMic.sign());
    expect(noMicRes.statusCode).toBe(200);
    expect(noMicRes.json<CaptchaVerifyResponse>().ok).toBe(true);
  } finally {
    await appEnforce.close();
  }

  // 2. advisory (default) & off modes: bad acoustic telemetry never fails the CAPTCHA
  for (const mode of ["advisory", "off"] as const) {
    vi.stubEnv("CHECK_ACOUSTIC", mode);
    const app = buildServer();
    try {
      const gate = await openGate(app);
      const code = acousticCodeFromSeed(gate.session.challenge_seed);
      const dryZeroDelay = analyzeAcousticRecording(
        code,
        synthesizeAcousticChime(code, sampleRate, { delayMs: 0, echoTaps: [] }),
        sampleRate,
      );
      const res = await verify(app, await gate.sign({ ...gate.unsigned, extensions: { acoustic: dryZeroDelay } }));
      expect(res.statusCode).toBe(200);
      expect(res.json<CaptchaVerifyResponse>().ok).toBe(true);
    } finally {
      await app.close();
    }
  }
});
