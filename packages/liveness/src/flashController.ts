// Iso-luminant Red/Cyan split-screen FlashController (D-011 colours).
// Supports both imperative DOM panel updates (leftElement / rightElement) and
// state callbacks (onPolarityChange) for React views in Capture and Gate.

import type { FlashPolarity, FlashStep } from "@hp/schema";
import {
  flashScheduleFromSeed,
  getPanelColors,
  getPolarityAt,
  type FlashPaletteKey,
  type PanelColors,
} from "./schedule";

export interface StyleTarget {
  style: { backgroundColor: string };
}

export interface FlashControllerOptions {
  /** Precomputed server flash_schedule (preferred when provided by /api/session/init). */
  schedule?: readonly FlashStep[];
  /** Seed used to generate a schedule locally when `schedule` is omitted. */
  seed?: string;
  /** Duration in ms when generating a schedule from `seed` (default 60_000). */
  durationMs?: number;
  /** colour palette (default "max_flux"). */
  palette?: FlashPaletteKey;
  /** Optional left split-panel element whose backgroundColor is updated automatically. */
  leftElement?: StyleTarget | null;
  /** Optional right split-panel element whose backgroundColor is updated automatically. */
  rightElement?: StyleTarget | null;
  /** Optional callback fired whenever polarity or palette changes. */
  onPolarityChange?: (
    polarity: FlashPolarity | null,
    colors: PanelColors,
    elapsedMs: number,
  ) => void;
}

export interface FlashTickState {
  readonly elapsedMs: number;
  readonly polarity: FlashPolarity;
  readonly colors: PanelColors;
  readonly finished: boolean;
}

export class FlashController {
  readonly schedule: readonly FlashStep[];
  private palette: FlashPaletteKey;
  private leftElement: StyleTarget | null;
  private rightElement: StyleTarget | null;
  private readonly onPolarityChange?: FlashControllerOptions["onPolarityChange"];

  private startTimeMs: number | null = null;
  private lastAppliedPolarity: FlashPolarity | null = null;
  private lastAppliedPalette: FlashPaletteKey | null = null;
  private readonly totalDurationMs: number;

  constructor(options: FlashControllerOptions = {}) {
    if (options.schedule && options.schedule.length > 0) {
      this.schedule = options.schedule;
    } else if (options.seed !== undefined) {
      this.schedule = flashScheduleFromSeed(options.seed, options.durationMs ?? 60_000);
    } else {
      throw new Error("FlashController requires either `schedule` or `seed`.");
    }

    this.palette = options.palette ?? "max_flux";
    this.leftElement = options.leftElement ?? null;
    this.rightElement = options.rightElement ?? null;
    this.onPolarityChange = options.onPolarityChange;

    const lastStep = this.schedule[this.schedule.length - 1];
    this.totalDurationMs = lastStep ? lastStep.start_ms + lastStep.duration_ms : 0;
  }

  /** Attaches or detaches DOM panel elements after construction (handy with React refs). */
  attachPanels(leftElement: StyleTarget | null, rightElement: StyleTarget | null): void {
    this.leftElement = leftElement;
    this.rightElement = rightElement;
    if (this.startTimeMs !== null && this.lastAppliedPolarity !== null) {
      this.applyColors(this.lastAppliedPolarity, 0, true);
    }
  }

  setPalette(palette: FlashPaletteKey): void {
    this.palette = palette;
    if (this.startTimeMs !== null && this.lastAppliedPolarity !== null) {
      this.applyColors(this.lastAppliedPolarity, 0, true);
    }
  }

  getPalette(): FlashPaletteKey {
    return this.palette;
  }

  getDurationMs(): number {
    return this.totalDurationMs;
  }

  isRunning(): boolean {
    return this.startTimeMs !== null;
  }

  /** Pure lookup of polarity + panel colours at a given elapsed time. */
  getStateAt(elapsedMs: number): { polarity: FlashPolarity; colors: PanelColors } {
    const polarity = getPolarityAt(this.schedule, elapsedMs);
    return { polarity, colors: getPanelColors(polarity, this.palette) };
  }

  /** Starts the flash sequence at `nowMs` (defaults to performance.now()). */
  start(nowMs: number = defaultNow()): FlashTickState {
    this.startTimeMs = nowMs;
    this.lastAppliedPolarity = null;
    this.lastAppliedPalette = null;
    return this.update(nowMs);
  }

  /** Advances the flash panels to `nowMs` (call inside requestAnimationFrame). */
  update(nowMs: number = defaultNow()): FlashTickState {
    if (this.startTimeMs === null) {
      const colors = getPanelColors(null, this.palette);
      return { elapsedMs: 0, polarity: "neutral", colors, finished: false };
    }

    const elapsedMs = Math.max(0, nowMs - this.startTimeMs);
    const finished = this.totalDurationMs > 0 && elapsedMs >= this.totalDurationMs;
    const polarity = finished ? "neutral" : getPolarityAt(this.schedule, elapsedMs);
    const colors = this.applyColors(polarity, elapsedMs, false);

    return { elapsedMs, polarity, colors, finished };
  }

  /** Stops the flash sequence and resets panels to idle dark slate. */
  stop(): void {
    this.startTimeMs = null;
    this.lastAppliedPolarity = null;
    this.lastAppliedPalette = null;
    const colors = getPanelColors(null, this.palette);
    if (this.leftElement) this.leftElement.style.backgroundColor = colors.left;
    if (this.rightElement) this.rightElement.style.backgroundColor = colors.right;
    this.onPolarityChange?.(null, colors, 0);
  }

  private applyColors(
    polarity: FlashPolarity,
    elapsedMs: number,
    force: boolean,
  ): PanelColors {
    const colors = getPanelColors(polarity, this.palette);
    if (force || polarity !== this.lastAppliedPolarity || this.palette !== this.lastAppliedPalette) {
      this.lastAppliedPolarity = polarity;
      this.lastAppliedPalette = this.palette;
      if (this.leftElement) this.leftElement.style.backgroundColor = colors.left;
      if (this.rightElement) this.rightElement.style.backgroundColor = colors.right;
      this.onPolarityChange?.(polarity, colors, elapsedMs);
    }
    return colors;
  }
}

function defaultNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}
