/*
 * /record (D-018 #3/#4, T57 Apple native sheet): the plain version of the capture studio.
 * Same engine (CaptureController + LiveLivenessSession + optional device co-sign), none of the forensic read-outs.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  estimatePulse,
  preloadFaceLandmarker,
  pulseSampleFromFrame,
  settleAndLockCamera,
  stopCameraTracks,
  type PulseSample,
} from "@hp/liveness";
import { CaptureController, initialCaptureState, type CaptureOptions, type CaptureState } from "../capture/captureController";
import { RECORD_MAX_MS } from "@hp/schema";
import { LiveLivenessSession } from "../capture/liveLiveness";
import { classifyCameraError } from "../captcha/captchaState";
import { PlainPage } from "../check/PlainPage";
import { formatClock } from "../check/verdict";
import { recordOutcome, type RecordOutcome } from "./recordOutcome";

const btn = {
  primary:
    "inline-flex min-h-[44px] items-center justify-center rounded-full bg-[#0071e3] px-5 py-2.5 text-[15px] font-semibold text-white transition hover:bg-[#0077ed] active:scale-[0.99] disabled:opacity-50",
  record:
    "inline-flex min-h-[48px] items-center justify-center gap-2.5 rounded-full bg-[#e0241b] px-6 py-3 text-[15px] font-semibold text-white shadow-[0_2px_10px_rgba(224,36,27,0.3)] transition hover:bg-[#c81e16] active:scale-[0.98] disabled:opacity-50",
  secondary:
    "inline-flex min-h-[44px] items-center justify-center rounded-full border border-black/15 bg-[#eef0f4] px-5 py-2.5 text-[15px] font-medium text-[#111114] transition hover:bg-[#e0e3ea]",
  stopDark:
    "inline-flex min-h-[44px] items-center justify-center rounded-full border border-white/25 bg-white/18 px-6 py-2.5 text-[15px] font-medium text-white backdrop-blur-md transition hover:bg-white/28",
};

function recordCameraErrorMessage(err: unknown): string {
  const kind = classifyCameraError(err);
  if (kind === "no_camera") {
    return "No camera found on this device. Connect a camera and try again.";
  }
  if (kind === "camera_blocked") {
    return "Camera blocked: allow camera access in your browser, then try again.";
  }
  return "Couldn't start the camera. Please try again.";
}

export function RecordVideo(props: { options?: CaptureOptions }) {
  const navigate = useNavigate();
  const maxMs = props.options?.maxMs ?? RECORD_MAX_MS;
  const [state, setState] = useState<CaptureState>(() => initialCaptureState(maxMs));
  const [cameraError, setCameraError] = useState<string | null>(null);
  const controllerRef = useRef<CaptureController | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // skin colour per frame for the pulse; sealed into the signed manifest, never shown here.
  const pulseSamplesRef = useRef<PulseSample[]>([]);

  const stopCamera = () => {
    if (streamRef.current) void stopCameraTracks(streamRef.current); // T59: exposure back to automatic first
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  };

  useEffect(
    () => () => {
      controllerRef.current?.dispose();
      stopCamera();
    },
    [],
  );

  // Load the face tracker as the page opens.
  useEffect(() => {
    preloadFaceLandmarker().catch((e: unknown) => console.warn("face tracker preload failed", e));
  }, []);

  useEffect(() => {
    if (state.phase === "done" || state.phase === "error") stopCamera();
    if (state.phase === "error" && state.error) console.error("recording failed:", state.error); // details stay in the console
  }, [state.phase, state.error]);

  const downloadUrl = useMemo(() => {
    if (!state.result) return null;
    return URL.createObjectURL(new Blob([state.result.bytes as Uint8Array<ArrayBuffer>], { type: "video/mp4" }));
  }, [state.result]);
  useEffect(() => () => void (downloadUrl && URL.revokeObjectURL(downloadUrl)), [downloadUrl]);

  async function openCamera(): Promise<MediaStream | null> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      const insecure = typeof window !== "undefined" && window.isSecureContext === false;
      setCameraError(
        insecure
          ? "Camera blocked: allow camera access in your browser, then try again."
          : "No camera found on this device. Connect a camera and try again.",
      );
      return null;
    }

    const audio = { echoCancellation: false, noiseSuppression: false };
    // request natural dimensions matching viewport orientation without strict `exact` aspect constraints
    // that reject Android Camera2 sensors; Fmp4Recorder encodes upright from the <video> display dimensions.
    const isPortraitViewport =
      typeof window !== "undefined" && window.innerHeight > window.innerWidth;
    const preferredVideo: MediaTrackConstraints = isPortraitViewport
      ? { width: { ideal: 720 }, height: { ideal: 960 }, frameRate: { ideal: 30 }, facingMode: "user" }
      : { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: "user" };
    try {
      return await navigator.mediaDevices.getUserMedia({ video: preferredVideo, audio });
    } catch {
      // Mic denied or unavailable -> continue silently with camera-only.
      try {
        return await navigator.mediaDevices
          .getUserMedia({ video: preferredVideo })
          .catch(() => navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" } }));
      } catch (e) {
        console.warn("camera unavailable", e);
        setCameraError(recordCameraErrorMessage(e));
        return null;
      }
    }
  }

  async function start() {
    setCameraError(null);
    const stream = await openCamera();
    const video = videoRef.current;
    if (!stream || !video) return;
    streamRef.current = stream;
    video.srcObject = stream;
    await video.play().catch(() => {});
    const track = stream.getVideoTracks()[0];
    if (track) {
      // back to automatic, let exposure settle on the scene, then lock with the darkening guard.
      const lock = await settleAndLockCamera(track, video);
      console.debug("[record] camera lock", lock, track.getSettings?.());
    }

    // no side flash panels while filming; background tracker still collects pulse evidence.
    const liveness = new LiveLivenessSession({
      video,
      leftPanel: null,
      rightPanel: null,
      overlay: null,
      preset: "indoor",
      onFrame: (elapsedMs, polarity, frame) => {
        const s = pulseSampleFromFrame(elapsedMs, frame, polarity);
        if (s) pulseSamplesRef.current.push(s);
      },
    });
    void liveness.prepare();
    pulseSamplesRef.current = [];
    const controller = new CaptureController(setState, {
      webauthn: false, // no Windows Hello / passkey prompt on /record (Alex)
      maxMs,
      videoElement: video,
      extraExtensions: () => ({ pulse: estimatePulse(pulseSamplesRef.current) }),
      ...props.options,
      liveness,
    });
    controllerRef.current = controller;
    await controller.start(stream);
  }

  function reset() {
    controllerRef.current?.dispose();
    controllerRef.current = null;
    stopCamera();
    setCameraError(null);
    setState(initialCaptureState(maxMs));
  }

  const { phase } = state;
  const capturing = phase === "starting" || phase === "recording" || phase === "sealing";
  const outcome: RecordOutcome | null = recordOutcome(state);

  return (
    <PlainPage
      title="Record a video"
      intro="Record a short video of yourself. It carries hidden proof that a real person recorded it, which anyone can check later."
    >
      {/* D-036 / T73: full-screen upright camera preview filling the screen with zero side panels and zero black bars. */}
      <div className={capturing ? "fixed inset-0 z-50 bg-black" : "apple-sheet overflow-hidden rounded-[26px]"}>
        <div className={capturing ? "absolute inset-0 text-white" : "flex flex-col gap-5 p-4 sm:p-6"}>
          {/* Viewfinder */}
          <div
            className={
              capturing
                ? "absolute inset-0 overflow-hidden bg-black"
                : "relative aspect-video overflow-hidden rounded-[18px] bg-[#1c1c1e] ring-1 ring-black/10"
            }
          >
            <video
              ref={videoRef}
              muted
              playsInline
              className="h-full w-full -scale-x-100 object-cover"
            />
            {phase === "idle" && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 text-[#a1a1a6]">
                <span
                  aria-hidden="true"
                  className="flex h-12 w-12 items-center justify-center rounded-full bg-white/[0.08] text-white/80"
                >
                  <svg viewBox="0 0 24 24" fill="none" className="h-6 w-6">
                    <rect x="3" y="6.5" width="13.5" height="11" rx="2.5" stroke="currentColor" strokeWidth="1.7" />
                    <path
                      d="M16.5 10.2l4-2.2a.75.75 0 0 1 1.1.66v6.68a.75.75 0 0 1-1.1.66l-4-2.2"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
                <span className="text-sm font-medium text-white/75">Camera is off</span>
              </div>
            )}
            {phase === "done" && outcome?.kind === "saved" && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#248a3d]/90 text-white backdrop-blur-xs">
                <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white/20">
                  <svg viewBox="0 0 24 24" fill="none" className="h-6 w-6" aria-hidden="true">
                    <path
                      d="M5.5 12.5l4.2 4.2L18.5 7.5"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
                <span className="text-base font-semibold">Saved</span>
              </div>
            )}
          </div>

          {capturing && (
            <div
              className="absolute inset-x-0 bottom-0 z-20 flex flex-col items-center gap-3 bg-gradient-to-t from-black/70 to-transparent px-4 pt-16 pb-[max(2rem,env(safe-area-inset-bottom))] text-center"
              role="status"
              aria-live="polite"
            >
              <p className="text-base font-medium tracking-[-0.01em] sm:text-lg">
                {phase === "sealing"
                  ? state.cosign === "prompting"
                    ? "Confirm with your device (fingerprint, face or PIN)…"
                    : "Saving…"
                  : "Recording…"}
              </p>
              <p className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3.5 py-1 text-sm tabular-nums text-white/90">
                <span aria-hidden="true" className="inline-block h-2 w-2 animate-pulse rounded-full bg-[#ff3b30]" />
                {formatClock(state.elapsedMs)} / {formatClock(state.maxMs)}
              </p>
              {phase === "recording" && (
                <button type="button" className={btn.stopDark} onClick={() => void controllerRef.current?.stop()}>
                  Stop
                </button>
              )}
            </div>
          )}

          {phase === "idle" && (
            <div className="flex flex-col gap-5">
              {/* Primary action row */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" className={btn.record} onClick={() => void start()}>
                    <span
                      aria-hidden="true"
                      className="inline-flex h-4 w-4 items-center justify-center rounded-full border-[1.75px] border-white/80"
                    >
                      <span className="h-2 w-2 rounded-full bg-white" />
                    </span>
                    Record
                  </button>
                  <span className="text-[14px] font-medium text-[#3f3f46]">
                    Up to {formatClock(state.maxMs)}. Stops by itself.
                  </span>
                </div>
              </div>

              {/* iOS grouped settings deck (projector-safe contrast) */}
              <div className="divide-y divide-black/10 overflow-hidden rounded-[18px] border border-black/14 bg-[#eff1f5]">
                {/* Calm preparation hint */}
                <div className="flex items-start gap-2.5 px-3.5 py-3 text-[13px] leading-relaxed text-[#3f3f46] sm:px-4">
                  <svg
                    viewBox="0 0 20 20"
                    fill="none"
                    className="mt-0.5 h-4 w-4 shrink-0 text-[#52525b]"
                    aria-hidden="true"
                  >
                    <circle cx="10" cy="10" r="3.5" stroke="currentColor" strokeWidth="1.6" />
                    <path
                      d="M10 2.5v1.8M10 15.7v1.8M2.5 10h1.8M15.7 10h1.8M4.7 4.7l1.3 1.3M14 14l1.3 1.3M15.3 4.7L14 6M6 14l-1.3 1.3"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  </svg>
                  <p>
                    Make sure your face is well lit and hold the camera steady while recording.
                  </p>
                </div>
              </div>

              {cameraError && (
                <p
                  data-testid="record-camera-error"
                  className="rounded-[16px] border border-[#b45309]/35 bg-[#fff6e5] px-4 py-3 text-sm font-medium text-[#7c3400]"
                  role="alert"
                >
                  {cameraError}
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {outcome && (
        <div
          data-testid="record-outcome"
          data-kind={outcome.kind}
          aria-live="polite"
          className={`apple-sheet flex flex-col gap-5 rounded-[24px] p-5 sm:p-6 ${
            outcome.kind === "saved" ? "!border-[#248a3d]/20 !bg-[#f3fbf5]" : "!border-[#ff9f0a]/25 !bg-[#fffaf0]"
          }`}
        >
          <div className="flex items-start gap-3.5">
            <span
              aria-hidden="true"
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white ${
                outcome.kind === "saved" ? "bg-[#248a3d]" : "bg-[#d97706]"
              }`}
            >
              {outcome.kind === "saved" ? (
                <svg viewBox="0 0 20 20" fill="none" className="h-5 w-5">
                  <path
                    d="M4.5 10.5l3.5 3.5L15.5 6.5"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              ) : (
                <svg viewBox="0 0 20 20" fill="none" className="h-5 w-5">
                  <path d="M10 6v4.5M10 13.75v.25" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
                </svg>
              )}
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-semibold tracking-[-0.015em] text-[#1d1d1f]">{outcome.title}</h2>
              <p className="mt-1 text-[15px] leading-relaxed text-[#424245]">{outcome.message}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2.5">
            {downloadUrl && state.result && (
              <a href={downloadUrl} download={state.result.fileName} className={btn.primary}>
                Download video
              </a>
            )}
            {state.result && (
              <button
                type="button"
                className={btn.secondary}
                onClick={() => navigate("/check", { state: { bytes: state.result!.bytes, filename: state.result!.fileName } })}
              >
                Check this video
              </button>
            )}
            <button type="button" className={btn.secondary} onClick={reset}>
              Record again
            </button>
          </div>
        </div>
      )}
    </PlainPage>
  );
}
