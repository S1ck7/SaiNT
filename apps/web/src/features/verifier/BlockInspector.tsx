import type { ChunkProof, ChunkVerification } from "@hp/schema";
import {
  HudButton,
  HudPanel,
  formatBlockNumber,
  formatTimeRange,
  truncateHash,
} from "../../components";

export interface BlockInspectorProps {
  chunk: ChunkVerification;
  manifestChunk: ChunkProof | null;
  onSeek: (startMs: number) => void;
}

const STATUS_BADGE: Record<
  ChunkVerification["status"],
  { label: string; className: string; tone: "emerald" | "crimson" | "slate" }
> = {
  valid: {
    label: "BLOCK VALID · SHA-256 MATCH",
    className: "border-emerald-400/50 bg-emerald-500/15 text-emerald-200",
    tone: "emerald",
  },
  tampered: {
    label: "TAMPERED · HASH MISMATCH",
    className: "border-rose-500/60 bg-rose-500/20 text-rose-200",
    tone: "crimson",
  },
  missing: {
    label: "MISSING · FRAGMENT ABSENT",
    className: "border-slate-500/50 bg-slate-700/40 text-slate-300",
    tone: "slate",
  },
};

function HashRow({
  label,
  value,
  highlight = "default",
}: {
  label: string;
  value: string | null;
  highlight?: "default" | "good" | "bad";
}) {
  const color =
    highlight === "good"
      ? "text-emerald-300"
      : highlight === "bad"
        ? "text-rose-300"
        : "text-slate-200";

  return (
    <div className="rounded-md border border-slate-800/90 bg-slate-900/70 px-3 py-2 font-mono">
      <div className="text-[10px] uppercase tracking-[0.14em] text-slate-500">{label}</div>
      <div className={`mt-0.5 break-all text-xs ${color}`}>{value ?? "— (not present)"}</div>
    </div>
  );
}

export function BlockInspector({ chunk, manifestChunk, onSeek }: BlockInspectorProps) {
  const badge = STATUS_BADGE[chunk.status];
  const hashesMatch =
    chunk.expected_hash !== null &&
    chunk.actual_hash !== null &&
    chunk.expected_hash === chunk.actual_hash;

  return (
    <HudPanel
      kicker={`BLOCK INSPECTOR // ${formatBlockNumber(chunk.index)}`}
      title={`Fragment ${formatBlockNumber(chunk.index)} · ${formatTimeRange(chunk.start_ms, chunk.end_ms)}`}
      tone={badge.tone}
      headerRight={
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`rounded border px-2 py-1 font-mono text-[11px] font-bold uppercase tracking-wider ${badge.className}`}
          >
            {badge.label}
          </span>
          <HudButton variant="ghost" size="sm" onClick={() => onSeek(chunk.start_ms)}>
            SEEK {Math.floor(chunk.start_ms / 1000)}s
          </HudButton>
        </div>
      }
    >
      <div className="space-y-3">
        {/* Expected vs Actual Chain Hash */}
        <div className="grid gap-2.5 lg:grid-cols-2">
          <HashRow label="Expected Chain Hash (Signed Manifest)" value={chunk.expected_hash} />
          <HashRow
            label="Actual Chain Hash (Recomputed from File)"
            value={chunk.actual_hash}
            highlight={chunk.status === "valid" ? "good" : chunk.status === "tampered" ? "bad" : "default"}
          />
        </div>

        {/* Comparison verdict pill */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-800/80 bg-slate-950/70 px-3.5 py-2 font-mono text-xs">
          <span className="text-slate-400">
            CHAIN LINK CHECK:{" "}
            <strong className={hashesMatch ? "text-emerald-300" : "text-rose-300"}>
              {chunk.status === "missing"
                ? "FRAGMENT REMOVED FROM MP4"
                : hashesMatch
                  ? "BIT-EXACT MATCH"
                  : "DIVERGENCE DETECTED IN THIS 2S WINDOW"}
            </strong>
          </span>
          {manifestChunk && (
            <span className="text-slate-500">
              PREV: {truncateHash(manifestChunk.prev_hash, 8, 6)}
            </span>
          )}
        </div>

        {/* Extra manifest details for this chunk */}
        {manifestChunk && (
          <div className="grid gap-2.5 sm:grid-cols-3">
            <div className="rounded-md border border-slate-800/80 bg-slate-900/50 px-3 py-2 font-mono text-xs">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">
                Fragment SHA-256
              </div>
              <div className="mt-0.5 text-slate-200" title={manifestChunk.fragment_sha256}>
                {truncateHash(manifestChunk.fragment_sha256, 8, 6)}
              </div>
            </div>

            <div className="rounded-md border border-slate-800/80 bg-slate-900/50 px-3 py-2 font-mono text-xs">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">
                Telemetry Hash (T_n)
              </div>
              <div className="mt-0.5 text-slate-200" title={manifestChunk.telemetry_hash}>
                {truncateHash(manifestChunk.telemetry_hash, 8, 6)}
              </div>
            </div>

            <div className="rounded-md border border-slate-800/80 bg-slate-900/50 px-3 py-2 font-mono text-xs">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">
                Chunk Chromatic r
              </div>
              <div className="mt-0.5 text-cyan-200">
                {manifestChunk.liveness.chromatic_correlation.toFixed(3)}{" "}
                <span className="text-slate-500">
                  ({manifestChunk.liveness.face_detected ? "FACE OK" : "NO FACE"})
                </span>
              </div>
            </div>
          </div>
        )}
      </div>
    </HudPanel>
  );
}
