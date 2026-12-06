/*
 * left/right cheek chromaticity response vs the Red/Cyan flash wave, read from the signed
 * manifest (one point per flash step per chunk). A real 3D face makes L and R move in opposite
 * directions in step with the flash wave; a flat screen gives two flat or random lines.
 */
import type { ChunkStatus, FlashPolarity, ProofManifest } from "@hp/schema";

export interface LivenessPoint {
  chunk: number;
  polarity: FlashPolarity;
  signal: -1 | 0 | 1; // +1 = left red / right cyan
  left: number;
  right: number;
}

export interface LivenessSeries {
  points: LivenessPoint[];
  chunkStarts: number[]; // point index where each chunk begins
  chunkR: number[];
  maxAbs: number;
}

const SIGNAL: Record<FlashPolarity, -1 | 0 | 1> = {
  neutral: 0,
  left_red_right_cyan: 1,
  left_cyan_right_red: -1,
};

export function livenessSeries(manifest: Pick<ProofManifest, "chunks">): LivenessSeries {
  const points: LivenessPoint[] = [];
  const chunkStarts: number[] = [];
  const chunkR: number[] = [];
  for (const c of manifest.chunks) {
    chunkStarts.push(points.length);
    chunkR.push(c.liveness?.chromatic_correlation ?? 0);
    const l = c.liveness;
    if (!l) continue;
    l.flash_states.forEach((polarity, i) => {
      points.push({
        chunk: c.index,
        polarity,
        signal: SIGNAL[polarity] ?? 0,
        left: l.left_cheek_rb_delta[i] ?? 0,
        right: l.right_cheek_rb_delta[i] ?? 0,
      });
    });
  }
  const maxAbs = Math.max(1e-4, ...points.map((p) => Math.max(Math.abs(p.left), Math.abs(p.right))));
  return { points, chunkStarts, chunkR, maxAbs };
}

const W = 640;
const H = 200;
const PAD_X = 8;
const PAD_TOP = 10;
const PAD_BOTTOM = 26;

export interface LivenessChartProps {
  manifest: ProofManifest;
  chunkStatuses?: ChunkStatus[];
  className?: string;
}

export function LivenessChart({ manifest, chunkStatuses, className = "" }: LivenessChartProps) {
  const series = livenessSeries(manifest);
  const n = series.points.length;
  if (n === 0) {
    return <p className={`font-mono text-xs text-slate-500 ${className}`}>No per-step liveness data in this proof.</p>;
  }
  const plotH = H - PAD_TOP - PAD_BOTTOM;
  const mid = PAD_TOP + plotH / 2;
  const stepW = (W - 2 * PAD_X) / n;
  const x = (i: number) => PAD_X + (i + 0.5) * stepW;
  const y = (v: number) => mid - (v / series.maxAbs) * (plotH / 2) * 0.9;
  const line = (pick: (p: LivenessPoint) => number) =>
    series.points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(pick(p)).toFixed(1)}`).join(" ");
  const placeholder = manifest.extensions?.liveness_source === "placeholder";

  return (
    <div className={className}>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full rounded-md border border-slate-800 bg-slate-950" role="img" aria-label="Cheek response vs flash wave">
        {/* flash wave as background bands */}
        {series.points.map((p, i) => (
          <rect
            key={`band-${i}`}
            x={PAD_X + i * stepW}
            y={PAD_TOP}
            width={stepW}
            height={plotH}
            fill={p.signal === 1 ? "#ef4444" : p.signal === -1 ? "#06b6d4" : "#64748b"}
            opacity={p.signal === 0 ? 0.06 : 0.13}
          />
        ))}
        <line x1={PAD_X} x2={W - PAD_X} y1={mid} y2={mid} stroke="#334155" strokeDasharray="3 3" />
        {/* expected response: left cheek follows the wave */}
        <path
          d={series.points.map((p, i) => `${i === 0 ? "M" : "L"}${(PAD_X + i * stepW).toFixed(1)},${(mid - p.signal * plotH * 0.42).toFixed(1)} H${(PAD_X + (i + 1) * stepW).toFixed(1)}`).join(" ")}
          fill="none"
          stroke="#e2e8f0"
          strokeOpacity={0.35}
          strokeWidth={1}
        />
        <path d={line((p) => p.left)} fill="none" stroke="#fb7185" strokeWidth={2} />
        <path d={line((p) => p.right)} fill="none" stroke="#22d3ee" strokeWidth={2} />
        {/* chunk boundaries + per-chunk r */}
        {series.chunkStarts.map((start, ci) => {
          const status = chunkStatuses?.[ci];
          const color = status === "tampered" ? "#f43f5e" : status === "missing" ? "#64748b" : "#94a3b8";
          return (
            <g key={`chunk-${ci}`}>
              {ci > 0 && <line x1={PAD_X + start * stepW} x2={PAD_X + start * stepW} y1={PAD_TOP} y2={H - PAD_BOTTOM} stroke="#475569" />}
              <text x={PAD_X + start * stepW + 4} y={H - 9} fontSize={10} fontFamily="ui-monospace, monospace" fill={color}>
                #{String(ci + 1).padStart(2, "0")} r={series.chunkR[ci]!.toFixed(2)}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-slate-400">
        <span><span className="text-rose-400">━</span> left cheek Δ(R−B)</span>
        <span><span className="text-cyan-400">━</span> right cheek Δ(R−B)</span>
        <span><span className="text-slate-300">┅</span> flash wave (red band = left red / right cyan)</span>
        {placeholder && <span className="text-amber-300">liveness not measured in this capture (placeholder)</span>}
      </div>
    </div>
  );
}
