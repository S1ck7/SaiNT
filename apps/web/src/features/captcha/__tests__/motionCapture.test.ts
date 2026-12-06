import { describe, expect, it } from "vitest";
import { API_ROUTES, type CaptchaVerifyRequest, type SessionInitResponse } from "@hp/schema";
import { canonicalJSON, generateDeviceKey, utf8, verifyHybrid } from "@hp/core";
import { buildMotionTelemetry, isMotionTelemetry, type CheekFrameResult, type PhotometricScoreDetail } from "@hp/liveness";
import { initCaptchaSession, verifyCaptchaLiveness } from "../captchaClient";
import { faceCenter, isMobileMotionDevice, MotionRecorder, sensorStatus } from "../motionCapture";

function fakeWindow(opts: { coarse: boolean; touch: number; motion: boolean }) {
  return {
    DeviceMotionEvent: opts.motion ? function DeviceMotionEvent() {} : undefined,
    matchMedia: (q: string) => ({ matches: q === "(pointer: coarse)" && opts.coarse }),
    navigator: { maxTouchPoints: opts.touch },
  } as unknown as Window & typeof globalThis;
}

describe("motionCapture (D-020)", () => {
  it("only phones/tablets with a motion API take the tilt step; desktop is unchanged", () => {
    expect(isMobileMotionDevice(fakeWindow({ coarse: true, touch: 5, motion: true }))).toBe(true);
    expect(isMobileMotionDevice(fakeWindow({ coarse: false, touch: 0, motion: true }))).toBe(false); // desktop Chrome has the API
    expect(isMobileMotionDevice(fakeWindow({ coarse: true, touch: 5, motion: false }))).toBe(false);
    expect(isMobileMotionDevice(undefined)).toBe(false);
  });

  it("faceCenter averages both cheek polygons; no face -> null", () => {
    const frame = {
      faceDetected: true,
      leftPolyNorm: [{ x: 0.6, y: 0.5 }, { x: 0.7, y: 0.6 }],
      rightPolyNorm: [{ x: 0.3, y: 0.5 }, { x: 0.4, y: 0.6 }],
    } as unknown as CheekFrameResult;
    expect(faceCenter(frame)).toEqual({ x: 0.5, y: 0.55 });
    expect(faceCenter({ ...frame, faceDetected: false })).toBeNull();
    expect(faceCenter(null)).toBeNull();
  });

  it("sensor status: denied wins, no events -> unavailable", () => {
    const rec = new MotionRecorder();
    expect(sensorStatus("denied", rec)).toBe("denied");
    expect(sensorStatus("granted", rec)).toBe("unavailable");
    expect(sensorStatus(null, rec)).toBe("unavailable");
  });

  it("extensions.motion is sent inside the hybrid-signed payload", async () => {
    const key = await generateDeviceKey();
    let sent: CaptchaVerifyRequest & { extensions?: Record<string, unknown> } = null as never;
    let pqPub = "";
    const fetcher = async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (url === API_ROUTES.sessionInit) {
        pqPub = body.pq_pub_key;
        return new Response(JSON.stringify({ session_id: "g1", flash_schedule: [], challenge_seed: "s" } as unknown as SessionInitResponse));
      }
      sent = body;
      return new Response(JSON.stringify({ ok: false, reason: "x" }));
    };
    await initCaptchaSession(key.publicKeyB64, fetcher);
    const motion = buildMotionTelemetry([{ t: 10, beta: 20, gamma: 0 }], [{ t: 10, x: 0.5, y: 0.4 }], { sensor: "ok" });
    const detail = {
      wholeWindow: { flash_states: [], left_cheek_rb_delta: [], right_cheek_rb_delta: [], chromatic_correlation: 0, face_detected: true },
      summary: { passed: true, preset: "indoor", threshold: 0.55, chromatic_r: 0, depth_confidence: 0, sensor_fusion_present: false, hardware_attested: false },
    } as unknown as PhotometricScoreDetail;
    await verifyCaptchaLiveness({ sessionId: "g1", detail, key, extensions: { motion }, fetcher });

    expect(isMotionTelemetry(sent.extensions?.motion)).toBe(true);
    const { signature, pq_signature, ...unsigned } = sent;
    const ok = await verifyHybrid(utf8(canonicalJSON(unsigned)), { device_pub_key: key.publicKeyB64, pq_pub_key: pqPub }, { signature, pq_signature });
    expect(ok.valid).toBe(true);
    expect(ok.quantum_safe).toBe(true);
  });
});
