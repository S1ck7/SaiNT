/*
 * guided CAPTCHA as an explicit, pure state machine:
 *
 *   check (screen light + test tone, at the same time) -> tilt (phones) -> face -> flash -> submit
 *                    |                                          |
 *        (mic blocked / no Web Audio: light only)     (desktop / no gyroscope: skipped)
 *
 * Waiting steps (check, face) end in `retry` on timeout ("Try again" restarts only what failed);
 * camera / network failures end in `error`. The tilt step never blocks: one 10 s retry, then on.
 * The modal only renders the state and feeds events; all ordering rules live here (and are tested).
 */
import type { CaptchaErrorKind } from "./captchaState";

export type GuidedStep = "check" | "tilt" | "face" | "flash" | "submit" | "retry" | "error";
export type RetryableStep = "check" | "face";

export interface GuidedState {
  readonly step: GuidedStep;
  readonly hasMic: boolean;
  readonly isPhone: boolean;
  /** Parts of the combined check that already passed: they stay passed (and silent) across a retry. */
  readonly lightOk: boolean;
  readonly soundOk: boolean;
  /** Tilt attempt shown to the user (1, then one retry = 2). */
  readonly tiltAttempt: 1 | 2;
  /** Test tones played but not heard in this check ("Turn your volume up"). */
  readonly toneMisses: number;
  /** Which waiting step timed out, while in `retry`. */
  readonly retryOf: RetryableStep | null;
  readonly error: CaptchaErrorKind | null;
  /** Bumped every time a step (re)starts: the modal keys its per-step effect on it. */
  readonly run: number;
}

export type GuidedEvent =
  | { type: "LIGHT_OK" }
  | { type: "TONE_HEARD" }
  | { type: "TONE_NOT_HEARD" }
  | { type: "CHECK_TIMEOUT" }
  | { type: "SKIP_SOUND" } // no Web Audio, or "Continue without sound" on the retry screen
  | { type: "CONTINUE_ANYWAY" } // "Continue anyway" when the light failed: checks are advisory (D-027), never a lock-out (T62)
  | { type: "FACE_OK" }
  | { type: "FACE_TIMEOUT" }
  | { type: "TILT_PASSED" }
  | { type: "TILT_FAILED" } // a 10 s attempt ended without a passing window
  | { type: "TILT_NO_SENSOR" } // no gyroscope events / permission denied: ignored per D-023
  | { type: "FLASH_DONE" }
  | { type: "TRY_AGAIN" }
  | { type: "FAIL"; kind: CaptchaErrorKind };

export function startGuidedFlow(opts: { hasMic: boolean; isPhone: boolean }): GuidedState {
  return {
    step: "check",
    hasMic: opts.hasMic,
    isPhone: opts.isPhone,
    lightOk: false,
    soundOk: false,
    tiltAttempt: 1,
    toneMisses: 0,
    retryOf: null,
    error: null,
    run: 1,
  };
}

/** Sound is part of the check only with a usable mic. */
export const soundPending = (s: Pick<GuidedState, "hasMic" | "soundOk">) => s.hasMic && !s.soundOk;

const enter = (s: GuidedState, step: GuidedStep, patch: Partial<GuidedState> = {}): GuidedState => ({
  ...s,
  retryOf: null,
  ...patch,
  step,
  run: s.run + 1,
});

const afterCheck = (s: GuidedState) => (s.isPhone ? enter(s, "tilt", { tiltAttempt: 1 }) : enter(s, "face"));
/** Leaves the check as soon as every part passed; otherwise stays (same run: the other loop keeps going). */
const checkProgress = (s: GuidedState) => (s.lightOk && !soundPending(s) ? afterCheck(s) : s);

export function guidedReducer(s: GuidedState, e: GuidedEvent): GuidedState {
  if (e.type === "FAIL") return s.step === "error" ? s : enter(s, "error", { error: e.kind });
  switch (s.step) {
    case "check":
      if (e.type === "LIGHT_OK") return checkProgress({ ...s, lightOk: true });
      if (e.type === "TONE_HEARD") return checkProgress({ ...s, soundOk: true });
      if (e.type === "TONE_NOT_HEARD") return { ...s, toneMisses: s.toneMisses + 1 };
      if (e.type === "SKIP_SOUND") return checkProgress({ ...s, hasMic: false }); // no Web Audio: same as mic blocked
      if (e.type === "CHECK_TIMEOUT") return enter(s, "retry", { retryOf: "check" });
      return s;
    case "tilt":
      if (e.type === "TILT_PASSED" || e.type === "TILT_NO_SENSOR") return enter(s, "face");
      if (e.type === "TILT_FAILED") return s.tiltAttempt === 1 ? enter(s, "tilt", { tiltAttempt: 2 }) : enter(s, "face");
      return s;
    case "face":
      if (e.type === "FACE_OK") return enter(s, "flash");
      if (e.type === "FACE_TIMEOUT") return enter(s, "retry", { retryOf: "face" });
      return s;
    case "flash":
      return e.type === "FLASH_DONE" ? enter(s, "submit") : s;
    case "retry":
      if (e.type === "TRY_AGAIN" && s.retryOf) return enter(s, s.retryOf, { toneMisses: 0 });
      // "Continue without sound" is offered only when the light already passed.
      if (e.type === "SKIP_SOUND" && s.retryOf === "check" && s.lightOk) return afterCheck({ ...s, hasMic: false });
      if (e.type === "CONTINUE_ANYWAY" && s.retryOf === "check") return afterCheck(s);
      return s;
    default:
      return s; // submit / error are final for this modal
  }
}

/** Dots shown to the user: the guided steps this device will actually go through. */
export function guidedStepList(s: Pick<GuidedState, "isPhone">): GuidedStep[] {
  return ["check", ...(s.isPhone ? (["tilt"] as const) : []), "face", "flash"];
}

// Timeouts: every waiting step ends with a friendly message + "Try again", never an infinite wait.
/** Check: long enough to find the brightness and volume controls (~9 tones at 1.6 s each). */
export const CHECK_TIMEOUT_MS = 15_000;
/** Light: stay silent this long before advising "Turn your brightness up" (camera exposure settles in ~1-2 s). */
export const LIGHT_ADVICE_MS = 2_500;
/** Sound: stay silent until this many tones in a row were not heard (the first can be eaten by audio start-up). */
export const SOUND_ADVICE_MISSES = 2;
/** Sound: one tone + listening. */
export const SOUND_ATTEMPT_MS = 1_600;
/** Face: moving the laptop / phone into place takes a while. */
export const FACE_TIMEOUT_MS = 20_000;
/** Tilt: 10 s per attempt, scored on the trailing 3 s window several times a second. */
export const TILT_ATTEMPT_MS = 10_000;
export const TILT_SCORE_EVERY_MS = 250;
