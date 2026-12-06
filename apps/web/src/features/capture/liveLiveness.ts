/*
 * Real Red/Cyan photometric liveness for Capture Studio, plugged into CaptureController
 * through `CaptureOptions.liveness`. Wraps @hp/liveness:
 *   prepare()       load MediaPipe FaceLandmarker early (camera-on), so recording starts instantly
 *   begin(schedule) start the server-seeded flash panels + per-frame cheek sampling (RAF loop)
 *   chunk(s, e)     ChunkLiveness for one 2s fragment (goes into the hash chain telemetry)
 *   end()           stop flashes/sampling (panels back to idle)
 *   summary()       LivenessSummary for the manifest (D-011 thresholds + minDeltaD)
 * Time origin: begin() is called right after the recorder starts, so flash elapsed time and the
 * fragment start_ms share t=0; the scorer's lag search (<= MAX_CAMERA_LAG_MS) absorbs the rest.
 */
import {
  CheekTracker,
  FlashController,
  PhotometricScorer,
  drawCheekOverlay,
  type CheekFrameResult,
  type FlashPaletteKey,
  type PhotometricScoreDetail,
} from "@hp/liveness";
import type { ChunkLiveness, FlashPolarity, FlashStep, LivenessPreset, LivenessSummary } from "@hp/schema";
import type { LivenessProvider } from "./captureController";
import { PLACEHOLDER_SUMMARY, placeholderLiveness } from "./manifest";

export interface LiveLivenessStats {
  elapsedMs: number;
  polarity: FlashPolarity;
  faceLock: boolean;
  samples: number;
  /** Running lag-adjusted Pearson r over the session so far (null until enough samples). */
  r: number | null;
  passing: boolean | null;
}

export interface LiveLivenessOptions {
  video: HTMLVideoElement;
  leftPanel: HTMLElement | null;
  rightPanel: HTMLElement | null;
  overlay?: HTMLCanvasElement | null;
  preset?: LivenessPreset;
  palette?: FlashPaletteKey;
  onStats?: (stats: LiveLivenessStats) => void;
  onStatus?: (message: string) => void;
  /** Every tracked frame with the flash state at that moment (e.g. for the pulse, D-022). */
  onFrame?: (elapsedMs: number, polarity: FlashPolarity, frame: CheekFrameResult) => void;
  /** Injected for tests. */
  tracker?: CheekTracker;
}

const MIN_SAMPLES_FOR_LIVE_R = 12;
const STATS_INTERVAL_MS = 250;

export class LiveLivenessSession implements LivenessProvider {
  readonly source = "photometric_red_cyan";
  private readonly tracker: CheekTracker;
  private ready: Promise<void> | null = null;
  private trackerError: string | null = null;
  private flash: FlashController | null = null;
  private scorer: PhotometricScorer | null = null;
  private raf: number | null = null;
  private lastVideoTime = -1;
  private lastStatsAt = 0;
  private faceLock = false;
  /** Full diagnostics after summary(): lag curve, rLeft/rRight, deltaD, coverage. */
  detail: PhotometricScoreDetail | null = null;

  constructor(private readonly opts: LiveLivenessOptions) {
    this.tracker = opts.tracker ?? new CheekTracker();
  }

  get error(): string | null {
    return this.trackerError;
  }

  prepare(): Promise<void> {
    this.ready ??= this.tracker.init((m) => this.opts.onStatus?.(m)).then(
      (delegate) => this.opts.onStatus?.(`Face tracker ready (${delegate})`),
      (e: unknown) => {
        this.trackerError = `Face tracker unavailable: ${e instanceof Error ? e.message : String(e)}`;
        this.opts.onStatus?.(this.trackerError);
      },
    );
    return this.ready;
  }

  async begin(schedule: FlashStep[]): Promise<void> {
    await this.prepare();
    this.scorer = new PhotometricScorer(schedule, { preset: this.opts.preset ?? "indoor" });
    this.flash = new FlashController({
      schedule,
      palette: this.opts.palette ?? "max_flux",
      leftElement: this.opts.leftPanel,
      rightElement: this.opts.rightPanel,
    });
    const overlay = this.opts.overlay;
    const video = this.opts.video;
    if (overlay) {
      overlay.width = video.videoWidth || 640;
      overlay.height = video.videoHeight || 480;
    }
    this.flash.start(performance.now());
    this.raf = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number) => {
    const flash = this.flash;
    const scorer = this.scorer;
    if (!flash || !scorer) return;
    const st = flash.update(now);
    const video = this.opts.video;
    // Only run the landmarker when the camera delivered a new frame.
    if (this.tracker.isReady() && video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = video.currentTime;
      const frame = this.tracker.processFrame(video, now);
      if (frame) {
        scorer.addFrame(st.elapsedMs, frame);
        this.opts.onFrame?.(st.elapsedMs, st.polarity, frame);
        this.faceLock = frame.faceDetected;
        const ctx = this.opts.overlay?.getContext("2d");
        if (ctx && this.opts.overlay) drawCheekOverlay(ctx, this.opts.overlay.width, this.opts.overlay.height, frame, st.polarity);
      }
    }
    if (now - this.lastStatsAt >= STATS_INTERVAL_MS) {
      this.lastStatsAt = now;
      const samples = scorer.getSamples().length;
      const live = samples >= MIN_SAMPLES_FOR_LIVE_R ? scorer.finalize() : null;
      this.opts.onStats?.({
        elapsedMs: st.elapsedMs,
        polarity: st.polarity,
        faceLock: this.faceLock,
        samples,
        r: live ? live.r : null,
        passing: live ? live.passed : null,
      });
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  chunk(start_ms: number, end_ms: number, schedule: FlashStep[]): ChunkLiveness {
    return this.scorer ? this.scorer.scoreChunk(start_ms, end_ms) : placeholderLiveness(schedule, start_ms, end_ms);
  }

  end(): void {
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.raf = null;
    this.flash?.stop();
    this.flash = null;
    const ctx = this.opts.overlay?.getContext("2d");
    if (ctx && this.opts.overlay) ctx.clearRect(0, 0, this.opts.overlay.width, this.opts.overlay.height);
  }

  summary(): LivenessSummary {
    this.end();
    if (!this.scorer) return PLACEHOLDER_SUMMARY;
    this.detail = this.scorer.finalize({ hardwareAttested: false });
    return this.detail.summary;
  }
}
