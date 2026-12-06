import { afterEach, describe, expect, it, vi } from "vitest";
import { GATE_CAPTURE_MS } from "@hp/schema";
import { generateDeviceKey } from "@hp/core";
import {
  PhotometricScorer,
  acousticCodeFromSeed,
  analyzeAcousticRecording,
  createPrng,
  getPolarityAt,
  polarityToSignal,
  synthesizeAcousticChime,
} from "@hp/liveness";
import { buildServer } from "../../../../../api/src/server";
import { CAPTCHA_AUDIO_CONSTRAINTS, acquireCaptchaMedia } from "../acousticCapture";
import { initCaptchaSession, verifyCaptchaLiveness, type FetchLike } from "../captchaClient";
import {
  CAPTCHA_ERROR_MESSAGES,
  INITIAL_CAPTCHA_STATE,
  captchaReducer,
  classifyCameraError,
} from "../captchaState";
import { submitDemoSignUp } from "../../demoSite/demoSiteClient";

function makeInjectFetcher(app: ReturnType<typeof buildServer>): FetchLike {
  return async (input: string, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k] = v;
      }
    }
    const res = await app.inject({
      method: (init?.method ?? "GET") as "GET" | "POST",
      url: input,
      headers,
      payload: typeof init?.body === "string" ? init.body : undefined,
    });
    return new Response(res.body, {
      status: res.statusCode,
      headers: { "Content-Type": "application/json" },
    });
  };
}

describe("HumanCheck widget state machine", () => {
  it("transitions idle -> open -> verifying -> verified -> expire -> idle", () => {
    let s = INITIAL_CAPTCHA_STATE;
    expect(s).toEqual({ status: "idle" });

    s = captchaReducer(s, { type: "OPEN" });
    expect(s).toEqual({ status: "open" });

    s = captchaReducer(s, { type: "SUBMITTING" });
    expect(s).toEqual({ status: "verifying" });

    s = captchaReducer(s, {
      type: "VERIFIED",
      token: "opaque-proof",
      expiresAtIso: "2030-01-01T00:05:00.000Z",
    });
    expect(s).toEqual({
      status: "verified",
      token: "opaque-proof",
      expiresAtIso: "2030-01-01T00:05:00.000Z",
    });

    // Clicking while already verified is a no-op
    expect(captchaReducer(s, { type: "OPEN" })).toBe(s);
    expect(captchaReducer(s, { type: "CANCEL" })).toBe(s);

    // Expiry resets back to idle
    s = captchaReducer(s, { type: "EXPIRE" });
    expect(s).toEqual({ status: "idle" });
  });

  it("handles cancel, liveness failure, camera blocked, and retry", () => {
    const opened = captchaReducer(INITIAL_CAPTCHA_STATE, { type: "OPEN" });
    expect(captchaReducer(opened, { type: "CANCEL" })).toEqual({ status: "idle" });

    const failed = captchaReducer(opened, { type: "FAILED" });
    expect(failed).toEqual({
      status: "error",
      errorKind: "failed",
      message: "Couldn't verify, try again. Turn your screen brightness up and hold your face closer to the screen.",
    });
    expect(captchaReducer(failed, { type: "OPEN" })).toEqual({ status: "open" });

    const blocked = captchaReducer(opened, { type: "CAMERA_BLOCKED" });
    expect(blocked).toEqual({
      status: "error",
      errorKind: "camera_blocked",
      message: "Camera blocked: allow camera access",
    });
    expect(captchaReducer(blocked, { type: "OPEN" })).toEqual({ status: "open" });

    const noCam = captchaReducer(opened, { type: "NO_CAMERA" });
    expect(noCam).toEqual({
      status: "error",
      errorKind: "no_camera",
      message: CAPTCHA_ERROR_MESSAGES.no_camera,
    });
    expect(captchaReducer(noCam, { type: "OPEN" })).toEqual({ status: "open" });

    const offlineApi = captchaReducer(opened, { type: "API_UNREACHABLE" });
    expect(offlineApi).toEqual({
      status: "error",
      errorKind: "api_unreachable",
      message: CAPTCHA_ERROR_MESSAGES.api_unreachable,
    });
    expect(captchaReducer(offlineApi, { type: "OPEN" })).toEqual({ status: "open" });

    const reset = captchaReducer(
      { status: "verified", token: "x", expiresAtIso: "2030-01-01T00:00:00.000Z" },
      { type: "RESET" },
    );
    expect(reset).toEqual({ status: "idle" });
  });

  it("classifies browser camera permission, missing camera, and network errors cleanly", () => {
    expect(classifyCameraError(new DOMException("Permission denied", "NotAllowedError"))).toBe(
      "camera_blocked",
    );
    expect(classifyCameraError({ name: "NotFoundError", message: "No device" })).toBe(
      "no_camera",
    );
    expect(classifyCameraError({ name: "DevicesNotFoundError", message: "None" })).toBe(
      "no_camera",
    );
    expect(classifyCameraError(new Error("Camera access denied by user"))).toBe("camera_blocked");
    expect(classifyCameraError(new TypeError("Failed to fetch"))).toBe("api_unreachable");
    expect(classifyCameraError({ name: "CaptchaNetworkError", message: "Offline" })).toBe(
      "api_unreachable",
    );
    expect(classifyCameraError(new Error("Unexpected glitch"))).toBe("failed");
    expect(classifyCameraError(null)).toBe("failed");

    // Plain user-facing copy contains zero backend jargon
    const forbidden = /\b(SHA|Ed25519|ML-DSA|WebAuthn|JWT|token|ledger|hash|chain|nonce|session)\b/i;
    for (const msg of Object.values(CAPTCHA_ERROR_MESSAGES)) {
      expect(msg).not.toMatch(forbidden);
    }
  });
});

describe("CAPTCHA widget <-> Demo sign-up API end-to-end", () => {
  let app: ReturnType<typeof buildServer> | null = null;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (app) {
      await app.close();
      app = null;
    }
  });

  it("completes 5s flash check (hybrid PQ, flash-only) and unlocks POST /api/demo/signup", async () => {
    app = buildServer({}, ":memory:");
    await app.ready();
    const fetcher = makeInjectFetcher(app);

    const key = await generateDeviceKey();
    const init = await initCaptchaSession(key.publicKeyB64, fetcher);

    const scorer = new PhotometricScorer(init.flash_schedule, { preset: "indoor" });
    const rng = createPrng("captcha-widget-real");
    for (let tMs = 0; tMs < GATE_CAPTURE_MS; tMs += 40) {
      const sig = polarityToSignal(getPolarityAt(init.flash_schedule, tMs - 150));
      const cL = 0.24 + 0.03 * sig + (rng() - 0.5) * 0.008;
      const cR = 0.23 - 0.028 * sig + (rng() - 0.5) * 0.008;
      scorer.addSample({ tMs, cL, cR, d: cL - cR, faceDetected: true });
    }

    const verified = await verifyCaptchaLiveness({
      sessionId: init.session_id,
      detail: scorer.finalize(),
      key,
      fetcher,
    });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    // Demo sign-up form submits proof to server-side /api/demo/signup
    const signup = await submitDemoSignUp(
      {
        name: "Maya Lin",
        email: "maya@example.com",
        password: "strong-password-123",
        captchaProof: verified.token,
      },
      fetcher,
    );
    expect(signup.status).toBe("ok");
    if (signup.status === "ok") {
      expect(signup.account.name).toBe("Maya Lin");
      expect(signup.account.email).toBe("maya@example.com");
    }

    // Reusing the spent verification proof returns expired
    const replay = await submitDemoSignUp(
      {
        name: "Maya Lin",
        email: "maya2@example.com",
        password: "strong-password-123",
        captchaProof: verified.token,
      },
      fetcher,
    );
    expect(replay.status).toBe("expired");
  });

  it("rejects flat screen spoofs cleanly without minting a proof", async () => {
    app = buildServer({}, ":memory:");
    await app.ready();
    const fetcher = makeInjectFetcher(app);

    const key = await generateDeviceKey();
    const init = await initCaptchaSession(key.publicKeyB64, fetcher);

    const scorer = new PhotometricScorer(init.flash_schedule, { preset: "indoor" });
    const rng = createPrng("captcha-widget-spoof");
    for (let tMs = 0; tMs < GATE_CAPTURE_MS; tMs += 40) {
      const drift = 0.015 * Math.sin(tMs / 650);
      const cL = 0.2 + drift + (rng() - 0.5) * 0.015;
      const cR = 0.19 + drift + (rng() - 0.5) * 0.015;
      scorer.addSample({ tMs, cL, cR, d: cL - cR, faceDetected: true });
    }

    const res = await verifyCaptchaLiveness({
      sessionId: init.session_id,
      detail: scorer.finalize(),
      key,
      fetcher,
    });
    expect(res).toEqual({ ok: false, kind: "failed" });
  });

  it("signs extensions.acoustic and passes under CHECK_ACOUSTIC=enforce", async () => {
    vi.stubEnv("CHECK_ACOUSTIC", "enforce");
    app = buildServer({}, ":memory:");
    await app.ready();
    const fetcher = makeInjectFetcher(app);

    const key = await generateDeviceKey();
    const init = await initCaptchaSession(key.publicKeyB64, fetcher);

    const scorer = new PhotometricScorer(init.flash_schedule, { preset: "indoor" });
    for (let tMs = 0; tMs < GATE_CAPTURE_MS; tMs += 40) {
      const sig = polarityToSignal(getPolarityAt(init.flash_schedule, tMs - 150));
      const cL = 0.24 + 0.03 * sig;
      const cR = 0.23 - 0.028 * sig;
      scorer.addSample({ tMs, cL, cR, d: cL - cR, faceDetected: true });
    }

    const code = acousticCodeFromSeed(init.challenge_seed);
    const acoustic = analyzeAcousticRecording(
      code,
      synthesizeAcousticChime(code, 48_000, {
        delayMs: 46,
        echoTaps: [
          { delayMs: 24, gain: 0.2 },
          { delayMs: 52, gain: 0.12 },
        ],
        noiseRms: 0.002,
      }),
      48_000,
    );

    const verified = await verifyCaptchaLiveness({
      sessionId: init.session_id,
      detail: scorer.finalize(),
      key,
      acoustic,
      fetcher,
    });
    expect(verified.ok).toBe(true);
  });
});

describe("acquireCaptchaMedia single-prompt + mic-denied fallback (T39)", () => {
  it("requests camera + raw mic in one prompt when both are available", async () => {
    const calls: MediaStreamConstraints[] = [];
    const fakeStream = { getAudioTracks: () => [{} as MediaStreamTrack] } as MediaStream;
    const result = await acquireCaptchaMedia({
      async getUserMedia(c) {
        calls.push(c);
        return fakeStream;
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.audio).toEqual(CAPTCHA_AUDIO_CONSTRAINTS);
    expect(result).toEqual({ stream: fakeStream, hasAudio: true });
  });

  it("falls back to video-only when mic permission is denied or unavailable", async () => {
    const calls: MediaStreamConstraints[] = [];
    const videoOnlyStream = { getAudioTracks: () => [] } as unknown as MediaStream;
    const result = await acquireCaptchaMedia({
      async getUserMedia(c) {
        calls.push(c);
        if (c.audio) {
          throw new DOMException("Mic denied", "NotAllowedError");
        }
        return videoOnlyStream;
      },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.audio).toEqual(CAPTCHA_AUDIO_CONSTRAINTS);
    expect(calls[1]?.audio).toBe(false);
    expect(result).toEqual({ stream: videoOnlyStream, hasAudio: false });
  });
});
