import type { ButtonHTMLAttributes, ReactNode } from "react";

export type HudButtonVariant = "primary" | "emerald" | "amber" | "danger" | "ghost";
export type HudButtonSize = "sm" | "md" | "lg" | "xl";

export interface HudButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: HudButtonVariant;
  size?: HudButtonSize;
  icon?: ReactNode;
  loading?: boolean;
  fullWidth?: boolean;
}

const VARIANT_CLASSES: Record<HudButtonVariant, string> = {
  primary:
    "border-cyan-400/60 bg-cyan-500/15 text-cyan-100 hover:bg-cyan-400/25 hover:border-cyan-300 hover:shadow-[0_0_24px_rgba(34,211,238,0.28)] active:bg-cyan-400/30",
  emerald:
    "border-emerald-400/60 bg-emerald-500/15 text-emerald-100 hover:bg-emerald-400/25 hover:border-emerald-300 hover:shadow-[0_0_24px_rgba(16,185,129,0.28)] active:bg-emerald-400/30",
  amber:
    "border-amber-400/60 bg-amber-500/15 text-amber-100 hover:bg-amber-400/25 hover:border-amber-300 hover:shadow-[0_0_24px_rgba(245,158,11,0.28)] active:bg-amber-400/30",
  danger:
    "border-rose-500/65 bg-rose-500/18 text-rose-100 hover:bg-rose-500/30 hover:border-rose-400 hover:shadow-[0_0_24px_rgba(244,63,94,0.3)] active:bg-rose-500/35",
  ghost:
    "border-slate-700/80 bg-slate-900/60 text-slate-200 hover:bg-slate-800/80 hover:border-slate-500 hover:text-white active:bg-slate-800",
};

const SIZE_CLASSES: Record<HudButtonSize, string> = {
  sm: "px-3 py-1.5 text-xs gap-1.5",
  md: "px-4 py-2.5 text-sm gap-2",
  lg: "px-6 py-3.5 text-base gap-2.5",
  xl: "px-8 py-4 text-lg gap-3",
};

export function HudButton({
  variant = "primary",
  size = "lg",
  icon,
  loading = false,
  fullWidth = false,
  disabled,
  type = "button",
  className = "",
  children,
  ...rest
}: HudButtonProps) {
  const isDisabled = disabled || loading;

  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      className={[
        "inline-flex items-center justify-center rounded-md border font-mono font-semibold uppercase tracking-[0.12em] transition-all duration-150",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-400",
        "disabled:cursor-not-allowed disabled:opacity-45 disabled:shadow-none",
        "cursor-pointer select-none",
        VARIANT_CLASSES[variant],
        SIZE_CLASSES[size],
        fullWidth ? "w-full" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      {loading ? (
        <span
          aria-hidden="true"
          className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
        />
      ) : (
        icon && <span className="shrink-0">{icon}</span>
      )}
      <span>{children}</span>
    </button>
  );
}
