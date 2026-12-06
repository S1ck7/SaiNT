import type { TrustTier } from "@hp/schema";

export interface TrustTierMeta {
  label: string;
  shortLabel: string;
  code: string;
  description: string;
  palette: "emerald" | "amber" | "crimson" | "slate";
}

export const TRUST_TIER_META: Record<TrustTier, TrustTierMeta> = {
  verified_human_original: {
    label: "VERIFIED HUMAN ORIGINAL",
    shortLabel: "VERIFIED HUMAN",
    code: "TIER-1 // PASS",
    description: "Valid EOF uuid proof, Ed25519 signature, ledger match, intact 2s chain, and 3D liveness passed.",
    palette: "emerald",
  },
  matched_source_reencoded: {
    label: "MATCHED SOURCE · RE-ENCODED",
    shortLabel: "MATCHED SOURCE",
    code: "TIER-2 // SOFT-BIND",
    description: "Original uuid box stripped by re-encoding, recovered via perceptual ledger lookup.",
    palette: "amber",
  },
  tampered: {
    label: "TAMPERED",
    shortLabel: "TAMPERED",
    code: "TIER-3 // INTEGRITY FAIL",
    description: "Signature mismatch or one or more 2-second blocks failed SHA-256 chain replay.",
    palette: "crimson",
  },
  failed_liveness: {
    label: "FAILED LIVENESS",
    shortLabel: "FAILED LIVENESS",
    code: "TIER-4 // SPOOF / FLAT",
    description: "3D Red/Cyan chromatic correlation fell below threshold (possible flat-screen spoof).",
    palette: "slate",
  },
  unverified: {
    label: "UNVERIFIED",
    shortLabel: "UNVERIFIED",
    code: "TIER-0 // NO PROOF",
    description: "No embedded SaiNT uuid box and no ledger match found.",
    palette: "slate",
  },
};

export interface TrustTierBadgeProps {
  tier: TrustTier;
  size?: "sm" | "md" | "lg";
  compact?: boolean;
  hardwareAttested?: boolean;
  subtitle?: string;
  showDescription?: boolean;
  className?: string;
}

const PALETTE_CLASSES: Record<
  TrustTierMeta["palette"],
  { wrap: string; dot: string; code: string; title: string; hw: string }
> = {
  emerald: {
    wrap: "border-emerald-400/50 bg-emerald-500/12 text-emerald-100 shadow-[0_0_24px_rgba(16,185,129,0.16)]",
    dot: "bg-emerald-400 shadow-[0_0_10px_rgba(16,185,129,0.95)]",
    code: "text-emerald-300/90",
    title: "text-emerald-200",
    hw: "border-emerald-300/50 bg-emerald-400/15 text-emerald-200",
  },
  amber: {
    wrap: "border-amber-400/50 bg-amber-500/12 text-amber-100 shadow-[0_0_24px_rgba(245,158,11,0.14)]",
    dot: "bg-amber-400 shadow-[0_0_10px_rgba(245,158,11,0.95)]",
    code: "text-amber-300/90",
    title: "text-amber-200",
    hw: "border-amber-300/50 bg-amber-400/15 text-amber-200",
  },
  crimson: {
    wrap: "border-rose-500/55 bg-rose-500/14 text-rose-100 shadow-[0_0_24px_rgba(244,63,94,0.18)]",
    dot: "bg-rose-500 shadow-[0_0_10px_rgba(244,63,94,0.95)]",
    code: "text-rose-300/90",
    title: "text-rose-200",
    hw: "border-rose-300/50 bg-rose-400/15 text-rose-200",
  },
  slate: {
    wrap: "border-slate-500/45 bg-slate-800/60 text-slate-200",
    dot: "bg-slate-400",
    code: "text-slate-400",
    title: "text-slate-100",
    hw: "border-slate-400/40 bg-slate-700/50 text-slate-200",
  },
};

const SIZE_CLASSES: Record<NonNullable<TrustTierBadgeProps["size"]>, { pad: string; title: string; code: string }> = {
  sm: { pad: "px-2.5 py-1", title: "text-xs", code: "text-[10px]" },
  md: { pad: "px-3.5 py-2", title: "text-sm", code: "text-[11px]" },
  lg: { pad: "px-5 py-3.5", title: "text-lg", code: "text-xs" },
};

function TierIcon({ palette }: { palette: TrustTierMeta["palette"] }) {
  if (palette === "emerald") {
    return (
      <svg className="h-4 w-4 shrink-0" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 1.5L13.5 3.8V8.2C13.5 11.4 11.1 13.8 8 14.8C4.9 13.8 2.5 11.4 2.5 8.2V3.8L8 1.5Z" stroke="currentColor" strokeWidth="1.4" />
        <path d="M5.4 8.2L7.2 10L10.8 6.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (palette === "amber") {
    return (
      <svg className="h-4 w-4 shrink-0" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 2L14 13H2L8 2Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        <path d="M8 6.2V9.5M8 11.5V11.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  }
  if (palette === "crimson") {
    return (
      <svg className="h-4 w-4 shrink-0" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
        <path d="M5.6 5.6L10.4 10.4M10.4 5.6L5.6 10.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.5 2" />
      <path d="M5.5 8H10.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function TrustTierBadge({
  tier,
  size = "md",
  compact = false,
  hardwareAttested = false,
  subtitle,
  showDescription = false,
  className = "",
}: TrustTierBadgeProps) {
  const meta = TRUST_TIER_META[tier];
  const palette = PALETTE_CLASSES[meta.palette];
  const dims = SIZE_CLASSES[size];

  return (
    <div
      data-tier={tier}
      data-palette={meta.palette}
      className={[
        "inline-flex flex-col gap-1 rounded-md border font-mono",
        palette.wrap,
        dims.pad,
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${palette.dot}`} />
        <TierIcon palette={meta.palette} />
        <span className={`font-bold tracking-[0.1em] uppercase ${palette.title} ${dims.title}`}>
          {compact ? meta.shortLabel : meta.label}
        </span>
        {!compact && (
          <span className={`ml-auto tracking-[0.12em] uppercase ${palette.code} ${dims.code}`}>
            {meta.code}
          </span>
        )}
        {hardwareAttested && (
          <span
            className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${palette.hw}`}
          >
            HW PASSKEY
          </span>
        )}
      </div>
      {(subtitle || showDescription) && (
        <p className="font-sans text-xs leading-relaxed text-slate-300">
          {subtitle ?? meta.description}
        </p>
      )}
    </div>
  );
}
