import type { ReactNode } from "react";

export interface TiltStepProps {
  /** Whole or fractional seconds remaining in the current tilt attempt. */
  secondsLeft: number;
  /** Attempt number: 1 on the first try, 2 on the retry. */
  attempt: 1 | 2;
  /** True as soon as the tilt motion matches the face movement. */
  passed: boolean;
  /** Total duration of one tilt window in seconds (defaults to 10 per D-028). */
  totalSeconds?: number;
  /** Optional slot below the copy (e.g. StepDots or Cancel button). */
  children?: ReactNode;
}

const RING_RADIUS = 24;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function TiltStep({
  secondsLeft,
  attempt,
  passed,
  totalSeconds = 10,
  children,
}: TiltStepProps) {
  const safeTotal = Math.max(1, totalSeconds);
  const clampedSec = Math.max(0, Math.min(safeTotal, secondsLeft));
  const displaySec = Math.ceil(clampedSec);
  const fraction = passed ? 1 : clampedSec / safeTotal;
  const dashOffset = RING_CIRCUMFERENCE * (1 - fraction);

  const heading = passed
    ? "Tilt confirmed"
    : attempt === 2
      ? "One more tilt"
      : "Tilt your phone";

  const body = passed
    ? "Great — starting the final quick check."
    : attempt === 2
      ? "Rock your phone left and right at a steady pace while looking at the screen."
      : "Rock your phone left and right at a natural pace while keeping your face in view.";

  return (
    <div
      data-testid="tilt-step"
      data-attempt={attempt}
      data-passed={passed ? "true" : "false"}
      className="flex w-full max-w-xs flex-col items-center rounded-2xl border border-slate-200 bg-white px-4 py-5 text-center text-slate-900 shadow-sm sm:px-5 sm:py-6"
    >
      {/* Phone tilt animation + circular countdown ring */}
      <div className="flex items-center justify-center gap-5" aria-hidden="true">
        {/* Animated phone SVG (respects prefers-reduced-motion via .hp-phone-tilt) */}
        <svg viewBox="0 0 72 72" fill="none" className="h-16 w-16 shrink-0">
          {/* Left / right motion cue arcs */}
          {!passed && (
            <g stroke="#94a3b8" strokeWidth="2" strokeLinecap="round">
              <path d="M13 28C10 34 10 42 13 48" />
              <path d="M59 28C62 34 62 42 59 48" />
            </g>
          )}
          <g
            className={passed ? "" : "hp-phone-tilt"}
            style={passed ? undefined : { animationDuration: "1.1s" }}
          >
            <rect
              x="22"
              y="12"
              width="28"
              height="48"
              rx="6"
              fill={passed ? "#ecfdf5" : "#f8fafc"}
              stroke={passed ? "#10b981" : "#0f172a"}
              strokeWidth="2.5"
            />
            <rect
              x="31"
              y="16"
              width="10"
              height="2"
              rx="1"
              fill={passed ? "#10b981" : "#94a3b8"}
            />
            <circle cx="36" cy="54" r="1.8" fill={passed ? "#10b981" : "#94a3b8"} />
            {passed ? (
              <path
                d="M30.5 36.5L34.2 40.2L41.8 32"
                stroke="#10b981"
                strokeWidth="2.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : (
              <circle cx="36" cy="35" r="5" fill="#e2e8f0" stroke="#64748b" strokeWidth="1.6" />
            )}
          </g>
        </svg>

        {/* Circular countdown ring */}
        <div className="relative flex h-14 w-14 shrink-0 items-center justify-center">
          <svg viewBox="0 0 56 56" className="h-14 w-14 -rotate-90">
            <circle
              cx="28"
              cy="28"
              r={RING_RADIUS}
              fill="none"
              stroke="#e2e8f0"
              strokeWidth="4.5"
            />
            <circle
              cx="28"
              cy="28"
              r={RING_RADIUS}
              fill="none"
              stroke={passed ? "#10b981" : attempt === 2 ? "#f59e0b" : "#0f172a"}
              strokeWidth="4.5"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
              className="transition-[stroke-dashoffset,stroke] duration-150"
            />
          </svg>
          <span className="absolute text-sm font-semibold tabular-nums text-slate-900">
            {passed ? "✓" : `${displaySec}s`}
          </span>
        </div>
      </div>

      <div aria-live="polite" aria-atomic="true" className="mt-4 space-y-1.5">
        <h3 className="text-base font-semibold tracking-tight text-slate-900 sm:text-lg">
          {heading}
        </h3>
        <p className="text-sm leading-relaxed text-slate-600">{body}</p>
        {!passed && (
          <p className="sr-only">
            {displaySec} {displaySec === 1 ? "second" : "seconds"} left
          </p>
        )}
      </div>

      {children && <div className="mt-4 flex w-full flex-col items-center gap-3">{children}</div>}
    </div>
  );
}
