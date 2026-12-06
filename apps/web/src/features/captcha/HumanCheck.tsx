import { useEffect, useReducer, useRef } from "react";
import type { LivenessPreset } from "@hp/schema";
import { preloadFaceLandmarker, type FlashPaletteKey } from "@hp/liveness";
import { CaptchaFlashModal } from "./CaptchaFlashModal";
import { primeMotionPermission } from "./motionCapture";
import {
  INITIAL_CAPTCHA_STATE,
  captchaReducer,
  type CaptchaErrorKind,
  type CaptchaWidgetAction,
} from "./captchaState";
import type { CaptchaVerifyOutcome } from "./captchaClient";

export interface HumanCheckProps {
  /** Called with the opaque verification proof string once the check succeeds. */
  onVerified: (proof: string) => void;
  /** Called if a previously completed check expires before the form is submitted. */
  onExpired?: () => void;
  /** Called when the check fails, camera is blocked/missing, or service is unreachable. */
  onError?: (kind: CaptchaErrorKind) => void;
  /** Incrementing this number resets the widget back to its unchecked state. */
  resetSignal?: number;
  preset?: LivenessPreset;
  palette?: FlashPaletteKey;
}

const ERROR_ACTION_BY_KIND: Record<CaptchaErrorKind, CaptchaWidgetAction["type"]> = {
  failed: "FAILED",
  camera_blocked: "CAMERA_BLOCKED",
  no_camera: "NO_CAMERA",
  api_unreachable: "API_UNREACHABLE",
};

export function HumanCheck({
  onVerified,
  onExpired,
  onError,
  resetSignal = 0,
  preset = "indoor",
  palette = "max_flux",
}: HumanCheckProps) {
  const [state, dispatch] = useReducer(captchaReducer, INITIAL_CAPTCHA_STATE);
  const lastResetRef = useRef(resetSignal);
  const checkboxRef = useRef<HTMLButtonElement | null>(null);
  const wasModalOpenRef = useRef(false);

  const onVerifiedRef = useRef(onVerified);
  const onExpiredRef = useRef(onExpired);
  const onErrorRef = useRef(onError);
  onVerifiedRef.current = onVerified;
  onExpiredRef.current = onExpired;
  onErrorRef.current = onError;

  // Preload local MediaPipe assets on mount so the check works even if the network drops.
  useEffect(() => {
    void preloadFaceLandmarker().catch(() => {
      // Ignore preload errors; the modal will retry when opened.
    });
  }, []);

  // Reset externally when the host form requests a fresh verification.
  useEffect(() => {
    if (resetSignal !== lastResetRef.current) {
      lastResetRef.current = resetSignal;
      dispatch({ type: "RESET" });
    }
  }, [resetSignal]);

  // Restore keyboard focus to the checkbox when the modal closes.
  const isModalOpen = state.status === "open" || state.status === "verifying";
  useEffect(() => {
    if (wasModalOpenRef.current && !isModalOpen) {
      checkboxRef.current?.focus();
    }
    wasModalOpenRef.current = isModalOpen;
  }, [isModalOpen]);

  // Auto-expire verified state once its TTL elapses.
  useEffect(() => {
    if (state.status !== "verified") return;
    const msUntilExpiry = Date.parse(state.expiresAtIso) - Date.now();
    if (!Number.isFinite(msUntilExpiry)) return;
    const delay = Math.max(0, msUntilExpiry);
    const timer = window.setTimeout(() => {
      dispatch({ type: "EXPIRE" });
      onExpiredRef.current?.();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [state]);

  const handleBoxClick = () => {
    if (state.status === "verified" || state.status === "open" || state.status === "verifying") {
      return;
    }
    primeMotionPermission(); // iOS: motion permission must be requested inside this tap (D-020)
    dispatch({ type: "OPEN" });
  };

  const handleComplete = (outcome: CaptchaVerifyOutcome) => {
    if (outcome.ok) {
      dispatch({ type: "VERIFIED", token: outcome.token, expiresAtIso: outcome.expiresAtIso });
      onVerifiedRef.current(outcome.token);
    } else if (outcome.kind === "network") {
      dispatch({ type: "API_UNREACHABLE" });
      onErrorRef.current?.("api_unreachable");
    } else {
      dispatch({ type: "FAILED" });
      onErrorRef.current?.("failed");
    }
  };

  const handleError = (kind: CaptchaErrorKind) => {
    dispatch({ type: ERROR_ACTION_BY_KIND[kind] } as CaptchaWidgetAction);
    onErrorRef.current?.(kind);
  };

  const isBusy = isModalOpen;
  const isVerified = state.status === "verified";
  const isError = state.status === "error";

  const liveAnnouncement =
    state.status === "verified"
      ? "Verified. You can submit the form."
      : state.status === "verifying"
        ? "Checking..."
        : state.status === "error"
          ? state.message
          : "";

  return (
    <div className="w-full sm:max-w-[320px]">
      <button
        ref={checkboxRef}
        type="button"
        role="checkbox"
        aria-checked={isVerified}
        aria-busy={isBusy}
        aria-describedby={isError ? "human-check-error" : undefined}
        data-testid="human-check-box"
        data-status={state.status}
        onClick={handleBoxClick}
        className={[
          "flex min-h-[56px] w-full items-center justify-between gap-3 rounded-xl border bg-slate-50 px-4 py-3 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2",
          isVerified
            ? "border-emerald-300 bg-emerald-50/60"
            : isError
              ? "border-rose-300 bg-rose-50/40 hover:bg-rose-50/70"
              : "border-slate-300 hover:border-slate-400 hover:bg-white",
          isVerified ? "cursor-default" : "cursor-pointer",
        ].join(" ")}
      >
        <span className="flex items-center gap-3">
          {/* Checkbox / Spinner / Green Check */}
          <span
            aria-hidden="true"
            className={[
              "flex h-7 w-7 shrink-0 items-center justify-center rounded-md border-2 transition",
              isVerified
                ? "border-emerald-600 bg-emerald-600 text-white"
                : isBusy
                  ? "border-blue-500/40 bg-white"
                  : isError
                    ? "border-rose-400 bg-white"
                    : "border-slate-400 bg-white",
            ].join(" ")}
          >
            {isVerified ? (
              <svg viewBox="0 0 20 20" fill="none" className="h-4 w-4">
                <path
                  d="M4.5 10.5L8.2 14.2L15.5 6.3"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : isBusy ? (
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-blue-600 border-t-transparent" />
            ) : null}
          </span>

          <span className="text-sm font-medium text-slate-800">
            {isVerified ? "Verified" : isBusy ? "Checking..." : "I'm human"}
          </span>
        </span>

        {/* Subtle compact brand mark */}
        <span className="flex flex-col items-end leading-tight select-none">
          <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-600">
            <svg viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 text-slate-500" aria-hidden="true">
              <circle cx="10" cy="10" r="7.5" stroke="currentColor" strokeWidth="1.6" />
              <path
                d="M10 2.5A7.5 7.5 0 0 1 10 17.5"
                fill="currentColor"
                fillOpacity="0.18"
              />
            </svg>
            SaiNT
          </span>
          <span className="text-[10px] text-slate-500">Private check</span>
        </span>
      </button>

      {/* Screen-reader live region for all CAPTCHA status changes (T46) */}
      <div className="sr-only" aria-live="polite" aria-atomic="true" data-testid="human-check-live">
        {liveAnnouncement}
      </div>

      {isError && (
        <p id="human-check-error" role="alert" className="mt-2 text-sm font-medium text-rose-700">
          {state.message}
        </p>
      )}

      <CaptchaFlashModal
        open={isModalOpen}
        preset={preset}
        palette={palette}
        onSubmitting={() => dispatch({ type: "SUBMITTING" })}
        onComplete={handleComplete}
        onError={handleError}
        onCancel={() => dispatch({ type: "CANCEL" })}
      />
    </div>
  );
}
