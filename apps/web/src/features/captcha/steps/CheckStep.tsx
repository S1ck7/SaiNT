import type { ReactNode } from "react";

export interface CheckStepProps {
  /** Sound is checked too (false: mic blocked / no Web Audio). */
  withSound: boolean;
  /** Show "Turn your brightness up" (only once the light really is too low). */
  lightAdvice: boolean;
  /** Show "Turn your volume up" (only after missed test tones). */
  soundAdvice: boolean;
  /**
   * When true (default), renders a full-screen pure white backdrop so the screen
   * lights up the user's face. Pass `false` for inline previews.
   */
  fullscreen?: boolean;
  /** Optional slot rendered below the copy (e.g. StepDots or a Cancel button). */
  children?: ReactNode;
}

/** one loading view while screen light and sound are checked at the same time; advice only when needed. */
export function CheckStep({ withSound, lightAdvice, soundAdvice, fullscreen = true, children }: CheckStepProps) {
  const advice = [
    ...(lightAdvice ? [{ key: "light", text: "Turn your brightness up", icon: SUN }] : []),
    ...(soundAdvice ? [{ key: "sound", text: "Turn your volume up", icon: SPEAKER }] : []),
  ];

  const card = (
    <div
      data-testid="check-step"
      data-light={lightAdvice ? "adjust" : "checking"}
      data-sound={!withSound ? "off" : soundAdvice ? "adjust" : "checking"}
      className="flex w-full max-w-xs flex-col items-center rounded-2xl border border-slate-200 bg-white px-5 py-6 text-center text-slate-900 shadow-sm"
    >
      <div aria-hidden="true" className="h-12 w-12 animate-spin rounded-full border-4 border-slate-200 border-t-slate-600 motion-reduce:animate-none" />

      <div aria-live="polite" aria-atomic="true" className="mt-4 w-full space-y-1.5">
        <h3 className="text-lg font-semibold tracking-tight text-slate-900">
          {withSound ? "Checking your screen and sound…" : "Checking your screen…"}
        </h3>
        {advice.length === 0 ? (
          <p className="text-sm leading-relaxed text-slate-600">Look at the screen for a moment.</p>
        ) : (
          <ul className="mt-3 space-y-2 text-left">
            {advice.map((a) => (
              <li key={a.key} className="flex items-center gap-3 rounded-lg bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900">
                <span aria-hidden="true" className="text-amber-500">
                  {a.icon}
                </span>
                {a.text}
              </li>
            ))}
          </ul>
        )}
      </div>

      {children && <div className="mt-4 flex w-full flex-col items-center gap-3">{children}</div>}
    </div>
  );

  if (!fullscreen) return card;
  return <div className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-white px-4 py-6 text-slate-900">{card}</div>;
}

const SUN = (
  <svg viewBox="0 0 48 48" fill="none" className="h-6 w-6">
    <circle cx="24" cy="24" r="8.5" fill="currentColor" />
    <g stroke="currentColor" strokeWidth="3" strokeLinecap="round">
      <line x1="24" y1="6" x2="24" y2="11" />
      <line x1="24" y1="37" x2="24" y2="42" />
      <line x1="6" y1="24" x2="11" y2="24" />
      <line x1="37" y1="24" x2="42" y2="24" />
    </g>
  </svg>
);

const SPEAKER = (
  <svg viewBox="0 0 48 48" fill="none" className="h-6 w-6">
    <path d="M10 19H16.5L24.5 12.5V35.5L16.5 29H10C8.9 29 8 28.1 8 27V21C8 19.9 8.9 19 10 19Z" fill="currentColor" />
    <g stroke="currentColor" strokeWidth="3" strokeLinecap="round">
      <path d="M29.5 19.5C31.5 21.3 31.5 26.7 29.5 28.5" />
      <path d="M33.5 15.8C37.2 19.5 37.2 28.5 33.5 32.2" />
    </g>
  </svg>
);
