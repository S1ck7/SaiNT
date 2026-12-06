import type { ChunkStatus } from "@hp/schema";
import { formatBlockNumber, formatTimeRange, formatTimestamp, truncateHash } from "./format";

export interface TimelineBlock {
  /** 0-based chunk index (matches ChunkVerification.index). */
  index: number;
  start_ms: number;
  end_ms: number;
  status: ChunkStatus;
  expected_hash?: string | null;
  actual_hash?: string | null;
}

export interface BlockTimelineBarProps {
  blocks: TimelineBlock[];
  selectedIndex?: number | null;
  /** Optional current playback time in ms to highlight the playing chunk. */
  activeTimeMs?: number;
  onSelect?: (block: TimelineBlock) => void;
  /** Show an inline expected vs actual SHA-256 readout for the selected block. */
  showInspector?: boolean;
  className?: string;
}

const SEGMENT_STYLES: Record<
  ChunkStatus,
  { bar: string; text: string; label: string; glyph: string }
> = {
  valid: {
    bar: "border-emerald-400/60 bg-emerald-500/22 hover:bg-emerald-500/35 text-emerald-100",
    text: "text-emerald-300",
    label: "VALID",
    glyph: "✓",
  },
  tampered: {
    bar: "border-rose-500/80 bg-rose-500/28 hover:bg-rose-500/42 text-rose-100 shadow-[inset_0_0_16px_rgba(244,63,94,0.28)]",
    text: "text-rose-300",
    label: "TAMPERED",
    glyph: "✕",
  },
  missing: {
    bar: "border-slate-500/50 bg-slate-700/35 hover:bg-slate-700/55 text-slate-300 border-dashed",
    text: "text-slate-400",
    label: "MISSING",
    glyph: "—",
  },
};

export function BlockTimelineBar({
  blocks,
  selectedIndex = null,
  activeTimeMs,
  onSelect,
  showInspector = false,
  className = "",
}: BlockTimelineBarProps) {
  if (blocks.length === 0) {
    return (
      <div
        className={`rounded-md border border-dashed border-slate-700 bg-slate-900/50 px-4 py-6 text-center font-mono text-xs text-slate-400 ${className}`}
      >
        NO FRAGMENT BLOCKS LOADED
      </div>
    );
  }

  const validCount = blocks.filter((b) => b.status === "valid").length;
  const tamperedCount = blocks.filter((b) => b.status === "tampered").length;
  const missingCount = blocks.filter((b) => b.status === "missing").length;
  const selectedBlock =
    selectedIndex !== null ? blocks.find((b) => b.index === selectedIndex) ?? null : null;

  return (
    <div className={`space-y-3 ${className}`}>
      {/* Summary telemetry header */}
      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] uppercase tracking-[0.12em] text-slate-400">
        <span>DOMINO HASH CHAIN · {blocks.length} BLOCKS</span>
        <div className="flex items-center gap-3 tabular-nums">
          <span className="text-emerald-300">● {validCount} VALID</span>
          <span className={tamperedCount > 0 ? "text-rose-300 font-semibold" : "text-slate-500"}>
            ● {tamperedCount} TAMPERED
          </span>
          <span className="text-slate-400">● {missingCount} MISSING</span>
        </div>
      </div>

      {/* Clickable block bar */}
      <div
        role="group"
        aria-label="Video hash chain timeline"
        className="flex w-full items-stretch gap-1.5"
      >
        {blocks.map((block) => {
          const style = SEGMENT_STYLES[block.status];
          const isSelected = selectedIndex === block.index;
          const isPlaying =
            typeof activeTimeMs === "number" &&
            activeTimeMs >= block.start_ms &&
            activeTimeMs < block.end_ms;

          return (
            <button
              key={block.index}
              type="button"
              onClick={() => onSelect?.(block)}
              aria-pressed={isSelected}
              aria-label={`Block ${block.index + 1} (${formatTimeRange(block.start_ms, block.end_ms)}): ${style.label}`}
              className={[
                "group relative flex min-w-0 flex-1 flex-col items-center justify-between rounded-md border px-2 py-2.5 font-mono transition-all duration-150",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-400",
                onSelect ? "cursor-pointer" : "cursor-default",
                style.bar,
                isSelected ? "ring-2 ring-cyan-300 ring-offset-2 ring-offset-slate-950" : "",
                isPlaying ? "border-cyan-300 shadow-[0_0_16px_rgba(34,211,238,0.35)]" : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <div className="flex w-full items-center justify-between text-[11px] font-bold">
                <span>{formatBlockNumber(block.index)}</span>
                <span>{style.glyph}</span>
              </div>
              <div className="mt-1.5 truncate text-[10px] tabular-nums opacity-85">
                {formatTimestamp(block.start_ms)}
              </div>
              {isPlaying && (
                <span
                  aria-hidden="true"
                  className="absolute -top-1 left-1/2 h-1.5 w-6 -translate-x-1/2 rounded-full bg-cyan-300 shadow-[0_0_8px_rgba(34,211,238,0.9)]"
                />
              )}
            </button>
          );
        })}
      </div>

      {/* Optional inline expected vs actual hash inspector */}
      {showInspector && selectedBlock && (
        <div className="rounded-md border border-slate-800 bg-slate-950/90 px-4 py-3 font-mono text-xs">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="font-bold text-slate-100">
              BLOCK {formatBlockNumber(selectedBlock.index)} ·{" "}
              {formatTimeRange(selectedBlock.start_ms, selectedBlock.end_ms)}
            </span>
            <span className={`font-bold ${SEGMENT_STYLES[selectedBlock.status].text}`}>
              {SEGMENT_STYLES[selectedBlock.status].label}
            </span>
          </div>
          <div className="grid gap-1.5 text-[11px] sm:grid-cols-2">
            <div className="rounded border border-slate-800/90 bg-slate-900/60 px-2.5 py-1.5">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">Expected Hash</div>
              <div
                className="truncate text-slate-200"
                title={selectedBlock.expected_hash ?? undefined}
              >
                {selectedBlock.expected_hash ? truncateHash(selectedBlock.expected_hash, 12, 8) : "—"}
              </div>
            </div>
            <div className="rounded border border-slate-800/90 bg-slate-900/60 px-2.5 py-1.5">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">Actual Hash</div>
              <div
                className={
                  selectedBlock.status === "tampered"
                    ? "truncate text-rose-300"
                    : "truncate text-emerald-300"
                }
                title={selectedBlock.actual_hash ?? undefined}
              >
                {selectedBlock.actual_hash ? truncateHash(selectedBlock.actual_hash, 12, 8) : "—"}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
