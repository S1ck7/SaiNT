/*
 * guided human check: check (light + sound together) -> tilt (phones) -> face -> flash -> submit.
 * Ordering/gating rules live in the pure state machine `guidedFlow.ts`; this component owns the
 * hardware (camera + mic in ONE prompt, face tracker, motion sensor) and runs one loop per step.
 * The flash + chime + submit path is the T13/T39 one, only started later (session created at flash).
 */
import { useEffect, useRef, useState } from "react";
import { GATE_CAPTURE_MS, type LivenessPreset } from "@hp/schema";
import { generateDeviceKey } from "@hp/core";
import {
  CheekTracker,
  FACE_HOLD_MS,
  FlashController,
  LIGHT_HOLD_MS,
  LIGHT_MIN_FACE_Y,
  LIGHT_SMOOTHING,
  MOTION_WINDOW_MS,
  PhotometricScorer,
  assessFacePosition,
  assessLight,
  buildMotionTelemetry,
  computeFullscreenOval,
  faceLightLevel,
  meanLuma,
  resetCameraControls,
  stopCameraTracks,
  tryLockCameraControls,
  type AcousticTelemetry,
  type CheekFrameResult,
  type FacePositionSample,
  type FlashPaletteKey,
  type MotionTelemetry,
  type PreviewBoxOptions,
  IDLE_PANEL_COLOR,
} from "@hp/liveness";
import {
  BestTiltWindow,
  TILT_PASS_HOLD_MS,
  TILT_STRICT_SCORE,
  MotionRecorder,
  faceCenter,
  isMobileMotionDevice,
  sensorStatus,
  takeMotionPermission,
  tiltWindowTelemetry,
  type MotionPermission,
} from "./motionCapture";
import { clearCaptchaKey, initCaptchaSession, verifyCaptchaLiveness, type CaptchaVerifyOutcome } from "./captchaClient";
import { classifyCameraError, type CaptchaErrorKind } from "./captchaState";
import { acquireCaptchaMedia, startAcousticChime, startTestToneLoop, type AcousticChimeHandle } from "./acousticCapture";
import {
  CHECK_TIMEOUT_MS,
  FACE_TIMEOUT_MS,
  LIGHT_ADVICE_MS,
  SOUND_ADVICE_MISSES,
  SOUND_ATTEMPT_MS,
  TILT_ATTEMPT_MS,
  TILT_SCORE_EVERY_MS,
  guidedReducer,
  guidedStepList,
  soundPending,
  startGuidedFlow,
  type GuidedEvent,
  type GuidedState,
} from "./guidedFlow";
// visuals (presentational, props only).
import { CheckStep, FaceGuide, StepDots, TiltStep, type FaceGuideStatus } from "./steps";

export interface CaptchaFlashModalProps {
  open: boolean;
  preset?: LivenessPreset;
  palette?: FlashPaletteKey;
  onSubmitting: () => void;
  onComplete: (outcome: CaptchaVerifyOutcome) => void;
  onError: (kind: CaptchaErrorKind) => void;
  onCancel: () => void;
}

interface Hardware {
  stream: MediaStream;
  video: HTMLVideoElement;
  tracker: CheekTracker;
  motion: { recorder: MotionRecorder; permission: MotionPermission | null } | null;
  /** Window chosen in the tilt step, sent with the flash result. */
  motionTelemetry: MotionTelemetry | null;
  sessionId: string | null;
  acoustic: AcousticChimeHandle | null;
  flash: FlashController | null;
}

const PANEL_DARK = IDLE_PANEL_COLOR; // light grey = same light as a flash step (T71); no dark-blue panels (Alex)

/** Retry text naming only what failed. */
function retryCopy(s: GuidedState): string {
  if (s.retryOf === "face") return "We couldn't fit your face in the oval. Face the screen in good light, then try again.";
  const sound = soundPending(s);
  if (!s.lightOk && sound) return "We couldn't see enough light or hear the test tone. Turn your screen brightness and volume up, then try again.";
  if (!s.lightOk) return "We couldn't see enough light on your face. Turn your screen brightness up, then try again.";
  return "We couldn't hear the test tone. Turn your volume up, then try again.";
}

let lumaCanvas: HTMLCanvasElement | null = null;
/** Light level of the middle of the frame, used before a face is found (D-028 step 1). */
/** Camera frame aspect for mapping landmarks onto the cropped preview (4:3 until the video reports a size). */
const videoAspect = (v: HTMLVideoElement) => (v.videoWidth > 0 && v.videoHeight > 0 ? v.videoWidth / v.videoHeight : 4 / 3);

function centreLuma(video: HTMLVideoElement): number | null {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) return null;
  try {
    lumaCanvas ??= document.createElement("canvas");
    lumaCanvas.width = 32;
    lumaCanvas.height = 24;
    const ctx = lumaCanvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(video, w * 0.25, h * 0.25, w * 0.5, h * 0.5, 0, 0, 32, 24);
    return meanLuma(ctx.getImageData(0, 0, 32, 24).data);
  } catch {
    return null;
  }
}

export function CaptchaFlashModal({
  open,
  preset = "indoor",
  palette = "max_flux",
  onSubmitting,
  onComplete,
  onError,
  onCancel,
}: CaptchaFlashModalProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const leftPanelRef = useRef<HTMLDivElement | null>(null);
  const rightPanelRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const hwRef = useRef<Hardware | null>(null);
  const aliveRef = useRef(false);

  const [viewport, setViewport] = useState(() =>
    typeof window !== "undefined"
      ? { width: window.innerWidth, height: window.innerHeight }
      : { width: 1280, height: 720 },
  );
  const fullscreenOval = computeFullscreenOval(viewport.width, viewport.height);
  const previewBoxRef = useRef<PreviewBoxOptions>({
    previewAspect: viewport.width / Math.max(1, viewport.height),
    oval: fullscreenOval,
  });
  previewBoxRef.current = {
    previewAspect: viewport.width / Math.max(1, viewport.height),
    oval: fullscreenOval,
  };

  const [flow, setFlow] = useState<GuidedState | null>(null);
  const dispatch = (e: GuidedEvent) => setFlow((s) => (s ? guidedReducer(s, e) : s));

  const [lightAdvice, setLightAdvice] = useState(false);
  const [face, setFace] = useState<FaceGuideStatus>("searching");
  const [tiltSecondsLeft, setTiltSecondsLeft] = useState(TILT_ATTEMPT_MS / 1000);
  const [tiltPassed, setTiltPassed] = useState(false);
  const [flashPhase, setFlashPhase] = useState<"calibrating" | "flashing">("calibrating");
  const [progressPct, setProgressPct] = useState(0);
  const [remainingSec, setRemainingSec] = useState(Math.ceil(GATE_CAPTURE_MS / 1000));

  const onSubmittingRef = useRef(onSubmitting);
  const onCompleteRef = useRef(onComplete);
  const onErrorRef = useRef(onError);
  const onCancelRef = useRef(onCancel);
  onSubmittingRef.current = onSubmitting;
  onCompleteRef.current = onComplete;
  onErrorRef.current = onError;
  onCancelRef.current = onCancel;

  // Keyboard accessibility: focus modal control on open and allow Escape to cancel.
  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCancelRef.current();
      }
    };
    const syncViewport = () => {
      const el = stageRef.current;
      const width = el?.clientWidth || window.innerWidth;
      const height = el?.clientHeight || window.innerHeight;
      setViewport((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    syncViewport();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", syncViewport);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", syncViewport);
    };
  }, [open]);

  const releaseHardware = () => {
    const h = hwRef.current;
    hwRef.current = null;
    if (!h) return;
    h.acoustic?.abort();
    h.flash?.stop();
    h.motion?.recorder.stop();
    // exposure back to automatic before the camera closes (Windows keeps a manual setting); frames are no longer read.
    void stopCameraTracks(h.stream);
    h.video.srcObject = null;
    h.tracker.close();
    if (h.sessionId) clearCaptchaKey(h.sessionId);
  };

  // Hardware: camera + mic in ONE prompt, face tracker, motion sensor. Then the guided flow starts.
  useEffect(() => {
    if (!open) return;
    aliveRef.current = true;
    let cancelled = false;
    setFlow(null);

    void (async () => {
      // phones record the gyroscope (permission asked in the "I'm human" tap on iOS).
      const permissionPromise = takeMotionPermission();
      let motion: Hardware["motion"] = null;
      if (isMobileMotionDevice()) {
        const permission = permissionPromise ? await permissionPromise : null;
        if (cancelled) return;
        const recorder = new MotionRecorder();
        if (permission !== "denied") recorder.start();
        motion = { recorder, permission };
      }

      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
        motion?.recorder.stop();
        const insecure = typeof window !== "undefined" && window.isSecureContext === false;
        if (!cancelled) onErrorRef.current(insecure ? "camera_blocked" : "no_camera");
        return;
      }

      let acquired: Awaited<ReturnType<typeof acquireCaptchaMedia>>;
      try {
        acquired = await acquireCaptchaMedia(navigator.mediaDevices);
      } catch (err) {
        motion?.recorder.stop();
        if (!cancelled) onErrorRef.current(classifyCameraError(err));
        return;
      }
      const { stream } = acquired;
      const tracker = new CheekTracker();
      const video = videoRef.current;
      if (cancelled || !video) {
        motion?.recorder.stop();
        void stopCameraTracks(stream);
        return;
      }
      hwRef.current = { stream, video, tracker, motion, motionTelemetry: null, sessionId: null, acoustic: null, flash: null };

      try {
        // a webcam left in manual exposure by an earlier session starts dark: back to automatic first.
        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack) {
          const wasManual = await resetCameraControls(videoTrack);
          console.debug("[human-check] camera start", { wasManual }, videoTrack.getSettings?.()); // on-device checks
          if (cancelled) return;
        }
        video.srcObject = stream;
        if (video.readyState < 1) {
          await new Promise<void>((resolve) => {
            video.onloadedmetadata = () => resolve();
          });
        }
        await video.play();
        // Exposure is locked at the flash, not here: auto-exposure must settle on the bright screen first.
        await tracker.init();
        if (cancelled) return;
        setFlow(startGuidedFlow({ hasMic: acquired.hasAudio, isPhone: motion !== null }));
      } catch (err) {
        releaseHardware();
        if (!cancelled) onErrorRef.current(classifyCameraError(err));
      }
    })();

    return () => {
      cancelled = true;
      aliveRef.current = false;
      releaseHardware();
      setFlow(null);
    };
  }, [open]);

  // One loop per guided step; restarted whenever the machine (re)enters a step (flow.run).
  useEffect(() => {
    const h = hwRef.current;
    if (!flow || !h) return;
    let stopped = false;
    const cleanups: (() => void)[] = [];
    const later = (ms: number, fn: () => void) => {
      const id = setTimeout(() => !stopped && fn(), ms);
      cleanups.push(() => clearTimeout(id));
    };
    /** Calls `fn` once per new camera frame with the tracked face (null = no face). */
    const frames = (fn: (now: number, frame: CheekFrameResult | null) => void) => {
      let last = -1;
      let raf = 0;
      const tick = (now: number) => {
        if (stopped) return;
        if (h.video.readyState >= 2 && h.video.currentTime !== last) {
          last = h.video.currentTime;
          fn(now, h.tracker.processFrame(h.video, now));
        }
        if (!stopped) raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      cleanups.push(() => cancelAnimationFrame(raf));
    };

    switch (flow.step) {
      case "check": {
        // light and test tone run at the same time; only the parts not passed yet (a retry keeps the rest).
        // No confirmation screens: each part dispatches as soon as it passes, the reducer moves on once both did.
        setLightAdvice(false);
        later(CHECK_TIMEOUT_MS, () => dispatch({ type: "CHECK_TIMEOUT" }));
        if (!flow.lightOk) {
          let okSince: number | null = null;
          let startedAt: number | null = null;
          let level: number | null = null; // smoothed light level (T62)
          let loggedAt = -Infinity;
          let done = false;
          frames((now, frame) => {
            if (done) return;
            startedAt ??= now;
            const faceY = faceLightLevel(frame);
            const y = faceY ?? centreLuma(h.video);
            if (y !== null) level = level === null ? y : level + LIGHT_SMOOTHING * (y - level);
            if (now - loggedAt >= 1000) {
              loggedAt = now; // T62: real values for tuning the threshold on a device (DevTools console)
              console.debug("[human-check] light", { faceY, centreY: faceY === null ? y : centreLuma(h.video), level, min: LIGHT_MIN_FACE_Y });
            }
            if (assessLight(level) !== "ok") {
              okSince = null;
              if (now - startedAt >= LIGHT_ADVICE_MS) setLightAdvice(true); // advise only once it really is too dark
              return;
            }
            setLightAdvice(false); // light is fine now: no stale advice while the hold runs
            okSince ??= now;
            if (now - okSince >= LIGHT_HOLD_MS) {
              done = true;
              setLightAdvice(false);
              dispatch({ type: "LIGHT_OK" });
            }
          });
        }
        if (soundPending(flow)) {
          let heardOnce = false;
          const loop = startTestToneLoop(h.stream, {
            attemptMs: SOUND_ATTEMPT_MS,
            onResult: (heard) => {
              if (stopped || heardOnce) return;
              if (heard) {
                heardOnce = true;
                loop?.stop();
              }
              dispatch({ type: heard ? "TONE_HEARD" : "TONE_NOT_HEARD" });
            },
          });
          if (loop) cleanups.push(() => loop.stop());
          else dispatch({ type: "SKIP_SOUND" }); // no Web Audio: light only
        }
        break;
      }

      case "face": {
        setFace("searching");
        let okSince: number | null = null;
        let done = false;
        // Dev-only test hook (stripped from production builds): Chromium's fake camera has no face.
        const e2eFaceOk = import.meta.env.DEV && new URLSearchParams(window.location.search).get("e2e") === "face-ok";
        later(FACE_TIMEOUT_MS, () => !done && dispatch({ type: "FACE_TIMEOUT" }));
        frames((now, frame) => {
          if (done) return;
          const status = e2eFaceOk
            ? "ok"
            : assessFacePosition(frame, videoAspect(h.video), previewBoxRef.current).status;
          setFace(status);
          if (status !== "ok") {
            okSince = null;
            return;
          }
          okSince ??= now;
          if (now - okSince >= FACE_HOLD_MS) {
            done = true;
            dispatch({ type: "FACE_OK" });
          }
        });
        break;
      }

      case "tilt": {
        const m = h.motion;
        const sensor = m ? sensorStatus(m.permission, m.recorder) : "unavailable";
        if (!m || sensor !== "ok") {
          // No gyroscope events / permission denied: nothing to tilt-check, ignored per D-023.
          h.motionTelemetry = buildMotionTelemetry([], [], { sensor, durationMs: MOTION_WINDOW_MS });
          dispatch({ type: "TILT_NO_SENSOR" });
          break;
        }
        setTiltPassed(false);
        setTiltSecondsLeft(TILT_ATTEMPT_MS / 1000);
        const start = performance.now();
        const faceSamples: FacePositionSample[] = [];
        const best = new BestTiltWindow();
        let lastScoredAt = 0;
        let passingSince: number | null = null;
        let done = false;
        frames((now, frame) => {
          if (done) return;
          const t = now - start;
          const c = faceCenter(frame);
          if (c) faceSamples.push({ t, ...c });
          setTiltSecondsLeft(Math.max(0, Math.ceil((TILT_ATTEMPT_MS - t) / 1000)));
          if (t >= MOTION_WINDOW_MS && t - lastScoredAt >= TILT_SCORE_EVERY_MS) {
            lastScoredAt = t;
            // Same pure scoreMotion the server runs, with a bigger minimum tilt, and it must keep passing for TILT_PASS_HOLD_MS.
            const score = best.offer(tiltWindowTelemetry(m.recorder.since(start), faceSamples, t, "ok"), TILT_STRICT_SCORE);
            passingSince = score.passed ? (passingSince ?? t) : null;
            if (passingSince !== null && t - passingSince >= TILT_PASS_HOLD_MS) {
              done = true;
              h.motionTelemetry = best.telemetry;
              setTiltPassed(true);
              later(700, () => dispatch({ type: "TILT_PASSED" }));
              return;
            }
          }
          if (t >= TILT_ATTEMPT_MS) {
            done = true;
            // Best window of the last attempt; the server re-scores it (advisory, D-027).
            h.motionTelemetry = best.telemetry ?? tiltWindowTelemetry(m.recorder.since(start), faceSamples, t, "ok");
            dispatch({ type: "TILT_FAILED" });
          }
        });
        break;
      }

      case "flash": {
        setFlashPhase("calibrating");
        setProgressPct(0);
        setRemainingSec(Math.ceil(GATE_CAPTURE_MS / 1000));
        void (async () => {
          try {
            const deviceKey = await generateDeviceKey();
            // the gate session starts only now, so slow guided steps never hit its time limit.
            const initRes = await initCaptchaSession(deviceKey.publicKeyB64);
            if (stopped || hwRef.current !== h) {
              clearCaptchaKey(initRes.session_id);
              return;
            }
            h.sessionId = initRes.session_id;
            const flash = new FlashController({
              schedule: initRes.flash_schedule,
              palette,
              leftElement: leftPanelRef.current,
              rightElement: rightPanelRef.current,
            });
            h.flash = flash;
            const scorer = new PhotometricScorer(initRes.flash_schedule, { preset });
            const totalMs = flash.getDurationMs() || GATE_CAPTURE_MS;
            // Lock exposure / white balance now, pinned to what auto-exposure chose for the bright screen.
            const videoTrack = h.stream.getVideoTracks()[0];
            if (videoTrack) {
              // #6: undo the lock if it darkens the face (Android pinned exposure/ISO); the face sits in the frame centre here.
              const lock = await tryLockCameraControls(videoTrack, { measureLuma: () => centreLuma(h.video) });
              console.debug("[human-check] camera lock", lock, videoTrack.getSettings?.()); // for on-phone checks via remote devtools
            }
            if (stopped || hwRef.current !== h) return;
            h.acoustic = startAcousticChime(h.stream, initRes.challenge_seed);
            flash.start(performance.now());

            let last = -1;
            let raf = 0;
            const tick = (now: number) => {
              if (stopped) return;
              const state = flash.update(now);
              setProgressPct(Math.min(100, (state.elapsedMs / totalMs) * 100));
              setRemainingSec(Math.max(1, Math.ceil((totalMs - state.elapsedMs) / 1000)));
              setFlashPhase(state.polarity === "neutral" ? "calibrating" : "flashing");
              if (h.video.readyState >= 2 && h.video.currentTime !== last) {
                last = h.video.currentTime;
                const frame = h.tracker.processFrame(h.video, now);
                if (frame) scorer.addFrame(state.elapsedMs, frame);
                setFace(assessFacePosition(frame, videoAspect(h.video), previewBoxRef.current).status); // oval stays visible during the flash
              }
              if (!state.finished) {
                raf = requestAnimationFrame(tick);
                return;
              }

              // Submit: discard camera & mic locally BEFORE sending anything.
              const detail = scorer.finalize();
              const acousticPromise: Promise<AcousticTelemetry | null> = h.acoustic ? h.acoustic.finish() : Promise.resolve(null);
              h.acoustic = null;
              const motionTelemetry = h.motionTelemetry;
              const sessionId = initRes.session_id;
              h.sessionId = null; // the key is needed for the verify call; don't clear it on release
              releaseHardware();
              dispatch({ type: "FLASH_DONE" });
              setProgressPct(100);
              onSubmittingRef.current();
              void acousticPromise
                .then((acoustic) =>
                  verifyCaptchaLiveness({
                    sessionId,
                    detail,
                    key: deviceKey,
                    acoustic,
                    extensions: motionTelemetry ? { motion: motionTelemetry } : undefined,
                  }),
                )
                .then((outcome) => {
                  if (aliveRef.current) onCompleteRef.current(outcome);
                });
            };
            raf = requestAnimationFrame(tick);
            cleanups.push(() => cancelAnimationFrame(raf));
          } catch (err) {
            if (stopped) return;
            dispatch({ type: "FAIL", kind: classifyCameraError(err) });
            onErrorRef.current(classifyCameraError(err));
          }
        })();
        break;
      }

      default:
        break;
    }

    return () => {
      stopped = true;
      for (const fn of cleanups) fn();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restart only when a step is (re)entered
  }, [flow?.step, flow?.run]);

  if (!open) return null;

  const step = flow?.step ?? null;
  const steps = flow ? guidedStepList(flow) : [];
  const shownStep = step === "retry" ? flow?.retryOf : step;
  const dotCurrent = step === "submit" ? steps.length : Math.max(1, steps.indexOf(shownStep as (typeof steps)[number]) + 1);
  const soundAdvice = !!flow && soundPending(flow) && flow.toneMisses >= SOUND_ADVICE_MISSES; // silent on the first miss

  const instruction =
    step === null
      ? "Starting your camera..."
      : step === "check"
        ? "Checking your screen and sound."
        : step === "face"
          ? "Fit your face in the oval."
          : step === "tilt"
            ? "Slowly tilt your phone."
            : step === "flash"
              ? flashPhase === "calibrating"
                ? "Look straight at the screen."
                : "Hold still while the screen flashes."
              : step === "retry" && flow?.retryOf
                ? retryCopy(flow)
                : "Checking...";

  const dots = flow ? <StepDots current={dotCurrent} total={steps.length} className="mt-1.5" /> : null;
  const cancelButton = (
    <button
      ref={cancelBtnRef}
      type="button"
      onClick={onCancel}
      className="min-h-[44px] w-full rounded-xl border border-white/60 bg-white/90 px-4 py-2.5 text-sm font-medium text-slate-800 shadow-lg backdrop-blur-md transition hover:bg-white"
    >
      Cancel
    </button>
  );

  return (
    <div
      ref={stageRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="captcha-modal-title"
      aria-describedby="captcha-modal-desc"
      data-step={step ?? "starting"}
      className="fixed inset-0 z-50 overflow-hidden bg-slate-950"
    >
      {/* Full-screen mirrored live camera */}
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className="absolute inset-0 h-full w-full -scale-x-100 object-cover"
      />

      {/* Side light panels: only during the flash (the flash controller drives their colour through the refs) */}
      {(step === "flash" || step === "submit") && (
        <>
          <div
            ref={leftPanelRef}
            aria-hidden="true"
            className="hp-flash-edge hp-flash-edge-left pointer-events-none absolute inset-y-0 left-0 z-10 w-1/2"
            style={{ backgroundColor: PANEL_DARK }}
          />
          <div
            ref={rightPanelRef}
            aria-hidden="true"
            className="hp-flash-edge hp-flash-edge-right pointer-events-none absolute inset-y-0 right-0 z-10 w-1/2"
            style={{ backgroundColor: PANEL_DARK }}
          />
        </>
      )}

      {/* Full-screen face oval guide (synced with assessFacePosition); not during the tilt */}
      {(step === "face" || step === "flash" || step === "submit") && (
        <div className="pointer-events-none absolute inset-0 z-20">
          <FaceGuide status={face} oval={fullscreenOval} showVignette={false} />
        </div>
      )}

      {/* Subtle backdrop scrim on retry so the action card stands out cleanly */}
      {step === "retry" && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-20 bg-slate-950/45 backdrop-blur-[2px]" />
      )}

      {/* Minimal floating UI chrome centered in the clear middle band */}
      <div className="pointer-events-none relative z-30 flex h-full w-full flex-col items-center justify-between px-4 py-4 sm:py-6">
        <div className="pointer-events-auto w-full max-w-[290px] rounded-2xl border border-white/60 bg-white/90 px-4 py-2.5 text-center text-slate-900 shadow-lg backdrop-blur-md sm:max-w-[330px] sm:py-3">
          <h2 id="captcha-modal-title" className="text-sm font-semibold text-slate-900 sm:text-base">
            Quick human check
          </h2>
          {dots}
          <p id="captcha-modal-desc" aria-live="polite" className="mt-1.5 text-xs text-slate-700 sm:text-sm">
            {instruction}
          </p>
        </div>

        {step === "retry" && flow?.retryOf && (
          <div className="pointer-events-auto w-full max-w-[300px] rounded-2xl border border-slate-200 bg-white/95 p-4 text-slate-900 shadow-2xl backdrop-blur-md sm:max-w-[330px]">
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => dispatch({ type: "TRY_AGAIN" })}
                className="min-h-[44px] w-full rounded-xl bg-slate-900 px-3 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-700"
              >
                Try again
              </button>
              {flow.retryOf === "check" && !flow.lightOk && (
                <button
                  type="button"
                  onClick={() => dispatch({ type: "CONTINUE_ANYWAY" })}
                  className="min-h-[44px] w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
                >
                  Continue anyway
                </button>
              )}
              {flow.retryOf === "check" && flow.lightOk && soundPending(flow) && (
                <button
                  type="button"
                  onClick={() => dispatch({ type: "SKIP_SOUND" })}
                  className="min-h-[44px] w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
                >
                  Continue without sound
                </button>
              )}
            </div>
          </div>
        )}

        <div className="pointer-events-auto flex w-full max-w-[290px] flex-col items-center gap-2.5 sm:max-w-[330px]">
          {step === "tilt" && flow && (
            <TiltStep
              secondsLeft={tiltSecondsLeft}
              attempt={flow.tiltAttempt}
              passed={tiltPassed}
              totalSeconds={TILT_ATTEMPT_MS / 1000}
            />
          )}

          {(step === "flash" || step === "submit") && (
            <div className="w-full space-y-2 rounded-2xl border border-white/60 bg-white/90 px-4 py-3 text-slate-900 shadow-lg backdrop-blur-md">
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                <div
                  className="h-full rounded-full bg-emerald-500 transition-[width] duration-75"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-slate-700">
                <span>{step === "submit" ? "Almost done" : `${remainingSec}s left`}</span>
                <span>Video stays on your device</span>
              </div>
            </div>
          )}

          {cancelButton}
        </div>
      </div>

      {/* Step 1: full-screen white so the screen itself lights the face, while light + sound are checked (D-030) */}
      {step === "check" && flow && (
        <CheckStep withSound={flow.hasMic} lightAdvice={lightAdvice && !flow.lightOk} soundAdvice={soundAdvice}>
          {dots}
          <button
            type="button"
            onClick={onCancel}
            className="mt-2 min-h-[44px] w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-100"
          >
            Cancel
          </button>
        </CheckStep>
      )}
    </div>
  );
}
