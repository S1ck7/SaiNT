import { describe, expect, it } from "vitest";
import { guidedReducer, guidedStepList, soundPending, startGuidedFlow, type GuidedEvent, type GuidedState } from "../guidedFlow";

const run = (s: GuidedState, ...events: GuidedEvent["type"][]) =>
  events.reduce((acc, type) => guidedReducer(acc, (type === "FAIL" ? { type, kind: "failed" } : { type }) as GuidedEvent), s);

const desktop = startGuidedFlow({ hasMic: true, isPhone: false });
const phone = startGuidedFlow({ hasMic: true, isPhone: true });

describe("guided CAPTCHA state machine (D-030)", () => {
  it("starts with the combined check", () => {
    expect(desktop).toMatchObject({ step: "check", lightOk: false, soundOk: false });
  });

  it("check passes only once light AND sound passed, in either order, without a step change in between", () => {
    const lit = run(desktop, "LIGHT_OK");
    expect(lit).toMatchObject({ step: "check", lightOk: true, run: desktop.run }); // same run: the tone loop keeps going
    expect(run(lit, "TONE_HEARD").step).toBe("face");
    const heard = run(desktop, "TONE_HEARD");
    expect(heard).toMatchObject({ step: "check", soundOk: true, run: desktop.run });
    expect(run(heard, "LIGHT_OK").step).toBe("face");
  });

  it("missed tones are counted (sound advice) while the light can still pass", () => {
    const s = run(desktop, "TONE_NOT_HEARD", "LIGHT_OK", "TONE_NOT_HEARD");
    expect(s).toMatchObject({ step: "check", lightOk: true, toneMisses: 2 });
  });

  it("mic blocked: light alone passes the check", () => {
    const noMic = startGuidedFlow({ hasMic: false, isPhone: false });
    expect(soundPending(noMic)).toBe(false);
    expect(run(noMic, "LIGHT_OK").step).toBe("face");
  });

  it("no Web Audio (SKIP_SOUND during the check): same as mic blocked", () => {
    expect(run(desktop, "SKIP_SOUND")).toMatchObject({ step: "check", hasMic: false });
    expect(run(desktop, "SKIP_SOUND", "LIGHT_OK").step).toBe("face");
    expect(run(desktop, "LIGHT_OK", "SKIP_SOUND").step).toBe("face");
  });

  it("timeout with only sound failed -> retry keeps the light; Try again re-checks sound only; Continue without sound moves on", () => {
    const r = run(desktop, "LIGHT_OK", "TONE_NOT_HEARD", "CHECK_TIMEOUT");
    expect(r).toMatchObject({ step: "retry", retryOf: "check", lightOk: true, soundOk: false });
    const again = run(r, "TRY_AGAIN");
    expect(again).toMatchObject({ step: "check", lightOk: true, toneMisses: 0 });
    expect(run(again, "TONE_HEARD").step).toBe("face");
    expect(run(r, "SKIP_SOUND").step).toBe("face");
  });

  it("timeout with only light failed -> retry keeps the sound; Continue without sound is refused", () => {
    const r = run(desktop, "TONE_HEARD", "CHECK_TIMEOUT");
    expect(r).toMatchObject({ step: "retry", retryOf: "check", lightOk: false, soundOk: true });
    expect(run(r, "SKIP_SOUND")).toEqual(r);
    expect(run(r, "TRY_AGAIN", "LIGHT_OK").step).toBe("face");
  });

  it("light failed -> Continue anyway moves on (advisory, never a lock-out: T62); refused elsewhere", () => {
    expect(run(desktop, "TONE_HEARD", "CHECK_TIMEOUT", "CONTINUE_ANYWAY").step).toBe("face");
    expect(run(phone, "CHECK_TIMEOUT", "CONTINUE_ANYWAY")).toMatchObject({ step: "tilt", tiltAttempt: 1 });
    const faceRetry = run(desktop, "LIGHT_OK", "TONE_HEARD", "FACE_TIMEOUT");
    expect(run(faceRetry, "CONTINUE_ANYWAY")).toEqual(faceRetry);
    expect(run(desktop, "CONTINUE_ANYWAY")).toEqual(desktop);
  });

  it("timeout with both failed -> retry of both", () => {
    const r = run(desktop, "CHECK_TIMEOUT");
    expect(r).toMatchObject({ step: "retry", lightOk: false, soundOk: false });
    expect(run(r, "SKIP_SOUND")).toEqual(r);
    expect(run(r, "TRY_AGAIN", "LIGHT_OK").step).toBe("check");
  });

  it("phone: tilt comes before the face", () => {
    expect(run(phone, "LIGHT_OK", "TONE_HEARD")).toMatchObject({ step: "tilt", tiltAttempt: 1 });
    expect(run(phone, "LIGHT_OK", "TONE_HEARD", "TILT_PASSED").step).toBe("face");
    expect(run(phone, "LIGHT_OK", "TONE_HEARD", "TILT_PASSED", "FACE_OK").step).toBe("flash");
  });

  it("tilt: fail -> one retry -> face anyway; no gyroscope -> face", () => {
    const t = run(phone, "LIGHT_OK", "TONE_HEARD");
    const second = run(t, "TILT_FAILED");
    expect(second).toMatchObject({ step: "tilt", tiltAttempt: 2 });
    expect(second.run).toBeGreaterThan(t.run); // a fresh 10 s attempt
    expect(run(second, "TILT_FAILED").step).toBe("face");
    expect(run(t, "TILT_NO_SENSOR").step).toBe("face");
  });

  it("desktop skips tilt: check -> face -> flash", () => {
    expect(guidedStepList(desktop)).toEqual(["check", "face", "flash"]);
    expect(guidedStepList(phone)).toEqual(["check", "tilt", "face", "flash"]);
    expect(run(desktop, "LIGHT_OK", "TONE_HEARD", "TILT_PASSED").step).toBe("face");
  });

  it("face: ok -> flash; timeout -> retry -> face", () => {
    const f = run(desktop, "LIGHT_OK", "TONE_HEARD");
    expect(run(f, "FACE_OK").step).toBe("flash");
    const r = run(f, "FACE_TIMEOUT");
    expect(r).toMatchObject({ step: "retry", retryOf: "face" });
    expect(run(r, "TRY_AGAIN").step).toBe("face");
    expect(run(r, "SKIP_SOUND")).toEqual(r);
  });

  it("flash done -> submit (final)", () => {
    const s = run(desktop, "LIGHT_OK", "TONE_HEARD", "FACE_OK", "FLASH_DONE");
    expect(s.step).toBe("submit");
    expect(run(s, "TRY_AGAIN", "LIGHT_OK")).toEqual(s);
  });

  it("any step can fail into error (camera lost, network down); error is final", () => {
    for (const events of [[], ["LIGHT_OK", "TONE_HEARD"], ["LIGHT_OK", "TONE_HEARD", "TILT_PASSED", "FACE_OK"]] as GuidedEvent["type"][][]) {
      const e = run(run(phone, ...events), "FAIL");
      expect(e).toMatchObject({ step: "error", error: "failed" });
      expect(run(e, "TRY_AGAIN")).toEqual(e);
    }
  });

  it("every step entry bumps run (the modal restarts that step's loop on it)", () => {
    const a = run(desktop, "CHECK_TIMEOUT");
    const b = run(a, "TRY_AGAIN");
    expect(new Set([desktop.run, a.run, b.run]).size).toBe(3);
  });
});
