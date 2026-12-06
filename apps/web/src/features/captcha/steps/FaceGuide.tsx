import { useId } from "react";
import type { FaceGuideOval } from "@hp/liveness";

export type FaceGuideStatus = "searching" | "too-far" | "too-close" | "off-center" | "ok";

export const FACE_GUIDE_HINTS: Record<FaceGuideStatus, string> = {
  searching: "Look straight at the camera",
  "too-far": "Move a bit closer",
  "too-close": "Move a bit further back",
  "off-center": "Center your face in the oval",
  ok: "Hold still — looks good",
};

export interface FaceGuideProps {
  status: FaceGuideStatus;
  /** Optional custom hint text override. */
  hint?: string;
  /**
   * Optional normalized oval bounds for full-screen camera overlays.
   * When omitted, renders the 4:3 card oval (`240x180` viewBox).
   */
  oval?: FaceGuideOval;
  /** Whether to dim the area outside the oval (disable during color flashes so screen light stays at 100%). */
  showVignette?: boolean;
  /** Where to place the live hint pill in full-screen mode (`below` oval by default, `inside` for tilt). */
  hintPlacement?: "below" | "inside";
}

/**
 * Presentational oval overlay designed to sit directly over a `<video>` preview container
 * (`relative overflow-hidden`). Turns from grey/amber to crisp green when `status === "ok"`.
 */
export function FaceGuide({
  status,
  hint,
  oval,
  showVignette = true,
  hintPlacement = "below",
}: FaceGuideProps) {
  const maskId = useId();
  const isOk = status === "ok";
  const isSearching = status === "searching";
  const text = hint ?? FACE_GUIDE_HINTS[status];

  const strokeColor = isOk ? "#10b981" : isSearching ? "#e2e8f0" : "#f59e0b";
  const pillClasses = isOk
    ? "bg-emerald-600/95 text-white"
    : isSearching
      ? "bg-slate-900/85 text-white"
      : "bg-amber-500/95 text-slate-950";

  if (oval) {
    const cxPct = `${oval.cx * 100}%`;
    const cyPct = `${oval.cy * 100}%`;
    const rxPct = `${(oval.w / 2) * 100}%`;
    const ryPct = `${(oval.h / 2) * 100}%`;
    const hintTopPct =
      hintPlacement === "inside"
        ? Math.min(72, (oval.cy + oval.h * 0.34) * 100)
        : Math.min(78, (oval.cy + oval.h / 2) * 100 + 2);

    return (
      <div
        data-testid="face-guide"
        data-status={status}
        className="pointer-events-none absolute inset-0"
      >
        <svg aria-hidden="true" className="absolute inset-0 h-full w-full">
          {showVignette && (
            <>
              <defs>
                <mask id={maskId}>
                  <rect width="100%" height="100%" fill="white" />
                  <ellipse cx={cxPct} cy={cyPct} rx={rxPct} ry={ryPct} fill="black" />
                </mask>
              </defs>
              <rect
                width="100%"
                height="100%"
                fill="rgba(15, 23, 42, 0.24)"
                mask={`url(#${maskId})`}
              />
            </>
          )}
          <ellipse
            cx={cxPct}
            cy={cyPct}
            rx={rxPct}
            ry={ryPct}
            fill="none"
            stroke={strokeColor}
            strokeWidth={isOk ? "4" : "3"}
            strokeDasharray={isSearching ? "8 6" : undefined}
            className="transition-colors duration-200 drop-shadow-[0_2px_8px_rgba(15,23,42,0.55)]"
          />
        </svg>

        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          style={{ top: `${hintTopPct}%` }}
          className={`absolute left-1/2 z-10 max-w-[82%] -translate-x-1/2 rounded-full px-3.5 py-1.5 text-center text-xs font-semibold shadow-md backdrop-blur-sm transition-colors duration-200 sm:text-sm ${pillClasses}`}
        >
          {text}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="face-guide"
      data-status={status}
      className="pointer-events-none absolute inset-0 flex flex-col items-center justify-end"
    >
      {/* Subtle dark vignette with transparent oval cutout + crisp guide ring */}
      <svg
        viewBox="0 0 240 180"
        preserveAspectRatio="xMidYMid slice"
        aria-hidden="true"
        className="absolute inset-0 h-full w-full"
      >
        {showVignette && (
          <>
            <defs>
              <mask id={maskId}>
                <rect width="240" height="180" fill="white" />
                {/* Keep in sync with OVAL_* in packages/liveness/src/guide.ts */}
                <ellipse cx="120" cy="82" rx="56" ry="72" fill="black" />
              </mask>
            </defs>
            <rect
              width="240"
              height="180"
              fill="rgba(15, 23, 42, 0.42)"
              mask={`url(#${maskId})`}
            />
          </>
        )}
        <ellipse
          cx="120"
          cy="82"
          rx="56"
          ry="72"
          fill="none"
          stroke={strokeColor}
          strokeWidth={isOk ? "3.5" : "2.75"}
          strokeDasharray={isSearching ? "6 5" : undefined}
          className="transition-colors duration-200"
        />
      </svg>

      {/* Live hint badge at the bottom of the camera frame */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={`relative z-10 mb-2 max-w-[92%] rounded-full px-3 py-1 text-center text-xs font-semibold shadow-sm transition-colors duration-200 ${pillClasses}`}
      >
        {text}
      </div>
    </div>
  );
}
