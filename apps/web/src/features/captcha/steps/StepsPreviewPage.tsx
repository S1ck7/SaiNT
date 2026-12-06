import { useState } from "react";
import { CheckStep, type CheckStepProps } from "./CheckStep";
import { FaceGuide, type FaceGuideStatus } from "./FaceGuide";
import { StepDots } from "./StepDots";
import { TiltStep } from "./TiltStep";

type CheckState = Pick<CheckStepProps, "withSound" | "lightAdvice" | "soundAdvice">;
const CHECK_STATES: readonly { label: string; state: CheckState }[] = [
  { label: "Checking", state: { withSound: true, lightAdvice: false, soundAdvice: false } },
  { label: "Too dark", state: { withSound: true, lightAdvice: true, soundAdvice: false } },
  { label: "Not heard", state: { withSound: true, lightAdvice: false, soundAdvice: true } },
  { label: "Both", state: { withSound: true, lightAdvice: true, soundAdvice: true } },
  { label: "Mic blocked", state: { withSound: false, lightAdvice: false, soundAdvice: false } },
];
const FACE_STATES: readonly FaceGuideStatus[] = [
  "searching",
  "too-far",
  "too-close",
  "off-center",
  "ok",
];
const TILT_STATES: readonly { label: string; secondsLeft: number; attempt: 1 | 2; passed: boolean }[] = [
  { label: "Attempt 1 · 10s", secondsLeft: 10, attempt: 1, passed: false },
  { label: "Attempt 2 · 6s", secondsLeft: 6, attempt: 2, passed: false },
  { label: "Passed early", secondsLeft: 4, attempt: 1, passed: true },
];

/**
 * Dev-only visual preview page (`/dev/steps`) showing every state of the D-028 guided
 * CAPTCHA components. Plain light product look, 44px+ buttons, fits 360px wide.
 */
export function StepsPreviewPage() {
  const [fullscreenCheck, setFullscreenCheck] = useState<number | null>(null);

  return (
    <div className="mx-auto w-full max-w-4xl rounded-2xl bg-slate-50 px-3.5 py-5 text-slate-900 shadow-sm sm:rounded-3xl sm:px-8 sm:py-8">
      <header className="mb-6 space-y-1.5">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">
          Guided check visuals
        </h1>
        <p className="text-sm leading-relaxed text-slate-600 sm:text-[15px]">
          Every presentational step state for the guided human check. Fits mobile phones at 360 px
          wide.
        </p>
      </header>

      <div className="space-y-8">
        {/* 1. StepDots */}
        <section aria-labelledby="preview-dots" className="space-y-3">
          <h2 id="preview-dots" className="text-base font-semibold text-slate-900">
            Step progress dots
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-4">
            {[
              { current: 1, total: 4, label: "Phone · 1 / 4" },
              { current: 2, total: 4, label: "Phone · 2 / 4" },
              { current: 4, total: 4, label: "Phone · 4 / 4" },
              { current: 2, total: 3, label: "Desktop · 2 / 3" },
            ].map((item) => (
              <div
                key={item.label}
                className="flex flex-col items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-4"
              >
                <span className="text-xs font-medium text-slate-500">{item.label}</span>
                <StepDots current={item.current} total={item.total} />
              </div>
            ))}
          </div>
        </section>

        {/* 2. CheckStep (screen + sound together, D-030) */}
        <section aria-labelledby="preview-check" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="preview-check" className="text-base font-semibold text-slate-900">
              Screen and sound check
            </h2>
            <button
              type="button"
              onClick={() => setFullscreenCheck(0)}
              className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100"
            >
              Preview full-screen white
            </button>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {CHECK_STATES.map((cfg) => (
              <div key={cfg.label} className="flex flex-col items-center gap-2">
                <span className="text-xs font-medium text-slate-500">{cfg.label}</span>
                <CheckStep {...cfg.state} fullscreen={false}>
                  <StepDots current={1} total={4} />
                </CheckStep>
              </div>
            ))}
          </div>
        </section>

        {/* 4. FaceGuide */}
        <section aria-labelledby="preview-face" className="space-y-3">
          <h2 id="preview-face" className="text-base font-semibold text-slate-900">
            Face guide overlay
          </h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {FACE_STATES.map((status) => (
              <div key={status} className="flex flex-col items-center gap-2">
                <span className="text-xs font-medium text-slate-500">
                  status=&quot;{status}&quot;
                </span>
                <div className="relative aspect-[4/3] w-full max-w-[260px] overflow-hidden rounded-xl bg-slate-800">
                  <div
                    aria-hidden="true"
                    className="flex h-full w-full items-center justify-center bg-gradient-to-b from-slate-700 to-slate-900"
                  >
                    <div className="h-24 w-20 rounded-full bg-slate-600/50" />
                  </div>
                  <FaceGuide status={status} />
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* 5. TiltStep */}
        <section aria-labelledby="preview-tilt" className="space-y-3">
          <h2 id="preview-tilt" className="text-base font-semibold text-slate-900">
            Tilt step (phones)
          </h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            {TILT_STATES.map((cfg) => (
              <div key={cfg.label} className="flex flex-col items-center gap-2">
                <span className="text-xs font-medium text-slate-500">{cfg.label}</span>
                <TiltStep
                  secondsLeft={cfg.secondsLeft}
                  attempt={cfg.attempt}
                  passed={cfg.passed}
                >
                  <StepDots current={2} total={4} />
                </TiltStep>
              </div>
            ))}
          </div>
        </section>
      </div>

      {fullscreenCheck !== null && (
        <CheckStep {...CHECK_STATES[fullscreenCheck]!.state} fullscreen>
          <StepDots current={1} total={4} />
          <div className="flex w-full gap-2">
            <button
              type="button"
              onClick={() => setFullscreenCheck((prev) => ((prev ?? 0) + 1) % CHECK_STATES.length)}
              className="min-h-[44px] flex-1 rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700"
            >
              Toggle state
            </button>
            <button
              type="button"
              onClick={() => setFullscreenCheck(null)}
              className="min-h-[44px] flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100"
            >
              Close
            </button>
          </div>
        </CheckStep>
      )}
    </div>
  );
}
