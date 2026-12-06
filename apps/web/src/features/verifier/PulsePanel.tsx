// dev-only view of the webcam pulse stored in manifest.extensions.pulse.
// Background evidence: it is displayed, never used for the verdict.
import { isPulseResult, type PulseResult } from "@hp/liveness";
import type { ProofManifest } from "@hp/schema";

export function pulseFromManifest(manifest: Pick<ProofManifest, "extensions"> | null): PulseResult | null {
  const p = manifest?.extensions?.pulse;
  return isPulseResult(p) ? p : null;
}

export function pulseLabel(pulse: PulseResult | null): string {
  if (!pulse) return "No pulse data in this file";
  return pulse.detected && pulse.bpm !== null ? `Pulse ${pulse.bpm} bpm` : "No pulse detected";
}

export function PulsePanel({ manifest, className = "" }: { manifest: ProofManifest | null; className?: string }) {
  const pulse = pulseFromManifest(manifest);
  const wave = pulse?.waveform ?? [];
  const w = 240;
  const h = 40;
  const path = wave
    .map((v, i) => `${i === 0 ? "M" : "L"}${((i / Math.max(1, wave.length - 1)) * w).toFixed(1)},${(h / 2 - (v * h) / 2.4).toFixed(1)}`)
    .join(" ");
  return (
    <div className={`rounded-md border border-slate-800/80 bg-slate-950/70 px-3.5 py-2.5 ${className}`} data-testid="pulse-panel">
      <div className="flex items-baseline justify-between gap-3 font-mono">
        <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-rose-300">Webcam pulse (rPPG, POS)</span>
        <span className={`text-sm font-bold ${pulse?.detected ? "text-rose-300" : "text-slate-400"}`}>{pulseLabel(pulse)}</span>
      </div>
      {pulse && wave.length > 1 && (
        <svg viewBox={`0 0 ${w} ${h}`} className="mt-2 h-10 w-full" preserveAspectRatio="none" aria-label="Pulse waveform">
          <path d={path} fill="none" stroke={pulse.detected ? "#fb7185" : "#64748b"} strokeWidth="1.5" />
        </svg>
      )}
      {pulse && (
        <div className="mt-1 font-mono text-[10px] text-slate-500">
          SNR {pulse.snr.toFixed(1)} dB · {(pulse.duration_ms / 1000).toFixed(1)} s · background evidence only, never changes the verdict
        </div>
      )}
    </div>
  );
}
