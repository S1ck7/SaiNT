import { HudButton, HudPanel, formatBlockNumber } from "../../components";
import type { AttackSpec } from "./attacks";

export interface AttackCardProps {
  spec: AttackSpec;
  hasSource: boolean;
  fragmentCount: number;
  running: boolean;
  anyRunning: boolean;
  completed: boolean;
  onRun: () => void;
}

function AttackIcon({ id }: { id: AttackSpec["id"] }) {
  if (id === "swap-audio") {
    return (
      <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M4 14V10M8 17V7M12 20V4M16 16V8M20 13V11"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (id === "modify-frame") {
    return (
      <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="3" y="5" width="18" height="14" rx="2" stroke="currentColor" strokeWidth="1.8" />
        <path d="M8 9H16V15H8V9Z" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2.5 2" />
      </svg>
    );
  }
  return (
    <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="6.5" cy="7.5" r="2.5" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="6.5" cy="16.5" r="2.5" stroke="currentColor" strokeWidth="1.7" />
      <path d="M8.7 9.1L19 16.5M8.7 14.9L19 7.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

export function AttackCard({
  spec,
  hasSource,
  fragmentCount,
  running,
  anyRunning,
  completed,
  onRun,
}: AttackCardProps) {
  const tooShort = hasSource && fragmentCount > 0 && fragmentCount < spec.minFragments;
  const disabled = !hasSource || anyRunning || tooShort;

  return (
    <HudPanel
      kicker={spec.code}
      title={spec.title}
      tone={completed ? "crimson" : "amber"}
      headerRight={
        <span className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-rose-500/40 bg-rose-500/15 text-rose-300">
          <AttackIcon id={spec.id} />
        </span>
      }
      className="flex flex-col"
    >
      <div className="flex h-full flex-col justify-between gap-4">
        <div className="space-y-3">
          {/* Target pills */}
          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
            <span className="rounded border border-rose-500/45 bg-rose-500/12 px-2 py-0.5 font-semibold text-rose-200">
              TARGET {formatBlockNumber(spec.targetChunkIndex)}
            </span>
            <span className="rounded border border-slate-700 bg-slate-900/80 px-2 py-0.5 text-slate-300 tabular-nums">
              {spec.windowLabel}
            </span>
            {completed && (
              <span className="rounded border border-emerald-400/45 bg-emerald-500/15 px-2 py-0.5 font-semibold text-emerald-200">
                READY
              </span>
            )}
          </div>

          <p className="font-mono text-[11px] uppercase tracking-wider text-amber-300/90">
            SIMULATES: {spec.simulates}
          </p>

          <p className="text-sm leading-relaxed text-slate-300">{spec.summary}</p>

          {tooShort && (
            <p className="rounded border border-amber-400/35 bg-amber-500/10 px-2.5 py-1.5 font-mono text-[11px] text-amber-200">
              Requires at least {spec.minFragments} fMP4 blocks (source has {fragmentCount}).
            </p>
          )}
        </div>

        <HudButton
          variant="danger"
          size="md"
          fullWidth
          loading={running}
          disabled={disabled}
          onClick={onRun}
        >
          {running ? "RUNNING FFMPEG…" : spec.buttonLabel}
        </HudButton>
      </div>
    </HudPanel>
  );
}
