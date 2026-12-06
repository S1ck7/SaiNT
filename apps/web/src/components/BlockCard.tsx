import type { ChunkStatus } from "@hp/schema";
import { formatBlockNumber, formatTimeRange, truncateHash } from "./format";

export type BlockCardStatus = ChunkStatus | "pending";

export interface BlockCardProps {
  /** 0-based chunk index (index 0 renders as #01). */
  index: number;
  /** Full or truncated SHA-256 chain hash; null renders placeholder dashes. */
  hash: string | null;
  status: BlockCardStatus;
  startMs?: number;
  endMs?: number;
  notarized?: boolean;
  selected?: boolean;
  onClick?: () => void;
  className?: string;
}

const STATUS_STYLE: Record<
  BlockCardStatus,
  { border: string; bg: string; badge: string; glyph: string; label: string }
> = {
  valid: {
    border: "border-emerald-400/40 hover:border-emerald-300/70",
    bg: "bg-emerald-500/8",
    badge: "text-emerald-300",
    glyph: "✓",
    label: "Valid",
  },
  tampered: {
    border: "border-rose-500/60 hover:border-rose-400",
    bg: "bg-rose-500/12",
    badge: "text-rose-300",
    glyph: "✕",
    label: "Tampered",
  },
  missing: {
    border: "border-slate-600/60 hover:border-slate-400/70",
    bg: "bg-slate-800/45",
    badge: "text-slate-400",
    glyph: "—",
    label: "Missing",
  },
  pending: {
    border: "border-cyan-400/40 hover:border-cyan-300/70",
    bg: "bg-cyan-500/8",
    badge: "text-cyan-300",
    glyph: "◌",
    label: "Pending",
  },
};

export function BlockCard({
  index,
  hash,
  status,
  startMs,
  endMs,
  notarized = false,
  selected = false,
  onClick,
  className = "",
}: BlockCardProps) {
  const style = STATUS_STYLE[status];
  const blockNum = formatBlockNumber(index);
  const shortHash = truncateHash(hash);
  const hasRange = typeof startMs === "number" && typeof endMs === "number";

  const sharedClasses = [
    "group flex items-center justify-between gap-3 rounded-md border px-3 py-2 font-mono text-xs tabular-nums transition-all duration-150",
    style.border,
    style.bg,
    selected ? "ring-2 ring-cyan-400/80 ring-offset-1 ring-offset-slate-950" : "",
    onClick ? "cursor-pointer text-left" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const inner = (
    <>
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="font-bold text-slate-200">{blockNum}</span>
        <span className="truncate text-slate-300" title={hash ?? undefined}>
          {shortHash}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {hasRange && (
          <span className="text-[11px] text-slate-400">{formatTimeRange(startMs, endMs)}</span>
        )}
        {notarized && (
          <span
            title="Notarized live to ledger"
            className="rounded border border-cyan-400/40 bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-cyan-200"
          >
            WS
          </span>
        )}
        <span
          aria-label={style.label}
          className={`inline-flex h-5 w-5 items-center justify-center rounded font-bold ${style.badge}`}
        >
          {style.glyph}
        </span>
      </div>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-pressed={selected}
        className={sharedClasses}
      >
        {inner}
      </button>
    );
  }

  return <div className={sharedClasses}>{inner}</div>;
}
