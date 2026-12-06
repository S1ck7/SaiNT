import type { CSSProperties, ReactNode } from "react";

export type HudTone = "cyan" | "emerald" | "amber" | "crimson" | "slate";

export interface HudPanelProps {
  title?: string;
  kicker?: string;
  headerRight?: ReactNode;
  tone?: HudTone;
  padding?: "none" | "sm" | "md" | "lg";
  scanlines?: boolean;
  className?: string;
  children: ReactNode;
}

const TONE_STYLES: Record<HudTone, { border: string; accent: string; kicker: string; dot: string }> = {
  cyan: {
    border: "border-cyan-400/25",
    accent: "rgba(34, 211, 238, 0.85)",
    kicker: "text-cyan-300",
    dot: "bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.85)]",
  },
  emerald: {
    border: "border-emerald-400/30",
    accent: "rgba(16, 185, 129, 0.9)",
    kicker: "text-emerald-300",
    dot: "bg-emerald-400 shadow-[0_0_8px_rgba(16,185,129,0.85)]",
  },
  amber: {
    border: "border-amber-400/30",
    accent: "rgba(245, 158, 11, 0.9)",
    kicker: "text-amber-300",
    dot: "bg-amber-400 shadow-[0_0_8px_rgba(245,158,11,0.85)]",
  },
  crimson: {
    border: "border-rose-500/35",
    accent: "rgba(244, 63, 94, 0.9)",
    kicker: "text-rose-300",
    dot: "bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.85)]",
  },
  slate: {
    border: "border-slate-500/30",
    accent: "rgba(148, 163, 184, 0.75)",
    kicker: "text-slate-400",
    dot: "bg-slate-400",
  },
};

const PADDING_STYLES: Record<NonNullable<HudPanelProps["padding"]>, string> = {
  none: "",
  sm: "p-3.5",
  md: "p-5",
  lg: "p-6",
};

export function HudPanel({
  title,
  kicker,
  headerRight,
  tone = "cyan",
  padding = "md",
  scanlines = false,
  className = "",
  children,
}: HudPanelProps) {
  const style = TONE_STYLES[tone];
  const hasHeader = Boolean(title || kicker || headerRight);
  const cssVars = { "--hud-accent": style.accent } as CSSProperties;

  return (
    <section
      style={cssVars}
      className={[
        "hud-corner rounded-lg border bg-slate-950/80 backdrop-blur-md shadow-[0_12px_40px_rgba(0,0,0,0.45)]",
        style.border,
        scanlines ? "hud-scanlines" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {hasHeader && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 px-5 py-3.5">
          <div className="min-w-0">
            {kicker && (
              <div className="mb-0.5 flex items-center gap-2 font-mono text-[11px] font-semibold uppercase tracking-[0.16em]">
                <span className={`inline-block h-1.5 w-1.5 rounded-full ${style.dot}`} />
                <span className={style.kicker}>{kicker}</span>
              </div>
            )}
            {title && (
              <h2 className="truncate text-base font-semibold tracking-tight text-slate-100">
                {title}
              </h2>
            )}
          </div>
          {headerRight && <div className="shrink-0">{headerRight}</div>}
        </header>
      )}
      <div className={PADDING_STYLES[padding]}>{children}</div>
    </section>
  );
}
