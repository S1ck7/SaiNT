/**
 * Compact step progress dots for the D-028 guided CAPTCHA flow.
 * `current` is 1-based (`1..total`).
 */
export interface StepDotsProps {
  /** 1-based index of the current active step (`1..total`). */
  current: number;
  /** Total number of steps in the flow (e.g. 4 on desktop, 5 on phones). */
  total: number;
  className?: string;
}

export function StepDots({ current, total, className = "" }: StepDotsProps) {
  const safeTotal = Math.max(1, Math.round(total));
  const safeCurrent = Math.min(safeTotal, Math.max(1, Math.round(current)));

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={`Step ${safeCurrent} of ${safeTotal}`}
      data-testid="step-dots"
      data-current={safeCurrent}
      data-total={safeTotal}
      className={`inline-flex items-center justify-center gap-1.5 ${className}`.trim()}
    >
      {Array.from({ length: safeTotal }, (_, i) => {
        const stepNum = i + 1;
        const isDone = stepNum < safeCurrent;
        const isActive = stepNum === safeCurrent;
        return (
          <span
            key={stepNum}
            aria-hidden="true"
            className={[
              "h-2 rounded-full transition-all duration-200",
              isActive
                ? "w-6 bg-slate-900"
                : isDone
                  ? "w-2 bg-emerald-500"
                  : "w-2 bg-slate-300",
            ].join(" ")}
          />
        );
      })}
      <span className="sr-only">
        Step {safeCurrent} of {safeTotal}
      </span>
    </div>
  );
}
