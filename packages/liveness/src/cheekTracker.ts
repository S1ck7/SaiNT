// MediaPipe Face Landmarker Cheek ROI Tracker (approach1 1.5 M2, ported from T04 spike).
// Safe to import in Node: zero top-level DOM access; MediaPipe WASM loads lazily in init().

import type { FlashPolarity } from "@hp/schema";
import { computeChromaticity } from "./photometricScorer";
import { meanLuma } from "./guide";

export const MEDIAPIPE_VERSION = "0.10.18";
/*
 * served from localhost (apps/web/public/mediapipe/, filled by scripts/copy-mediapipe.mjs),
 * so capture and gate work with Wi-Fi off.
 */
export const DEFAULT_VISION_ESM_URL = "/mediapipe/vision_bundle.mjs";
export const DEFAULT_VISION_WASM_URL = "/mediapipe/wasm";
export const DEFAULT_FACE_LANDMARKER_MODEL_URL = "/mediapipe/face_landmarker.task";

/**
 * MediaPipe 468/478 Face Mesh malar cheek polygons (convex, strictly on fleshy cheeks):
 * - Anatomical LEFT cheek faces SCREEN LEFT (larger x in raw unmirrored camera coords).
 * - Anatomical RIGHT cheek faces SCREEN RIGHT (smaller x in raw unmirrored camera coords).
 */
export const CHEEK_POLYGON_LEFT = [347, 330, 266, 425, 411, 352] as const;
export const CHEEK_POLYGON_RIGHT = [118, 101, 36, 205, 187, 123] as const;
export const NOSE_BRIDGE_INDICES = [168, 6, 197, 195, 5, 4] as const;
/** Mid-forehead patch above the brows (FaceMesh indices), used only for the pulse. */
export const FOREHEAD_POLYGON = [109, 10, 338, 337, 151, 108] as const;

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export interface CheekRgbSample {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly y: number;
  readonly count: number;
}

export interface CheekFrameResult {
  readonly faceDetected: boolean;
  readonly leftPolyNorm: readonly Point2D[] | null;
  readonly rightPolyNorm: readonly Point2D[] | null;
  readonly noseLineNorm: readonly Point2D[] | null;
  readonly leftRgb: CheekRgbSample | null;
  readonly rightRgb: CheekRgbSample | null;
  /** Forehead mean RGB for the pulse; absent in older callers / mocks. */
  readonly foreheadRgb?: CheekRgbSample | null;
  /** Face outline landmarks (normalised camera frame) for the D-028 oval check; absent in mocks. */
  readonly faceOutlineNorm?: FaceOutline | null;
  readonly cL: number;
  readonly cR: number;
  readonly d: number;
}

/** MediaPipe face-mesh points: face sides (234 / 454), forehead top (10), chin (152), nose tip (1). */
export interface FaceOutline {
  readonly sideA: Point2D;
  readonly sideB: Point2D;
  readonly top: Point2D;
  readonly chin: Point2D;
  readonly nose: Point2D;
}

export interface FaceLandmarkerResultLike {
  faceLandmarks?: ReadonlyArray<ReadonlyArray<{ x: number; y: number; z?: number }>>;
}

export interface FaceLandmarkerLike {
  detectForVideo(video: HTMLVideoElement, timestampMs: number): FaceLandmarkerResultLike;
  close?: () => void;
}

export interface CheekTrackerOptions {
  visionEsmUrl?: string;
  wasmUrl?: string;
  modelAssetPath?: string;
  maxSampleWidth?: number;
  sampleStride?: number;
  /** Optional pre-built landmarker (useful for tests or custom model loading). */
  landmarker?: FaceLandmarkerLike;
}

interface VisionModuleLike {
  FilesetResolver: {
    forVisionTasks(wasmPath: string): Promise<unknown>;
  };
  FaceLandmarker: {
    createFromOptions(vision: unknown, options: Record<string, unknown>): Promise<FaceLandmarkerLike>;
  };
}

/** Ray-casting point-in-polygon test. */
export function pointInPolygon(px: number, py: number, poly: readonly Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Computes mean (R, G, B) and Rec.709 luminance inside a pixel-space polygon. */
export function samplePolygonRgb(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  polyPx: readonly Point2D[],
  stride = 2,
): CheekRgbSample {
  let minX = width;
  let maxX = 0;
  let minY = height;
  let maxY = 0;

  for (const pt of polyPx) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const x0 = Math.max(0, Math.floor(minX));
  const x1 = Math.min(width - 1, Math.ceil(maxX));
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(height - 1, Math.ceil(maxY));

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  for (let y = y0; y <= y1; y += stride) {
    const rowOffset = y * width;
    for (let x = x0; x <= x1; x += stride) {
      if (!pointInPolygon(x + 0.5, y + 0.5, polyPx)) continue;
      const idx = (rowOffset + x) * 4;
      sumR += rgba[idx];
      sumG += rgba[idx + 1];
      sumB += rgba[idx + 2];
      count += 1;
    }
  }

  if (count === 0) {
    const cx = Math.max(0, Math.min(width - 1, Math.round((x0 + x1) / 2)));
    const cy = Math.max(0, Math.min(height - 1, Math.round((y0 + y1) / 2)));
    const idx = (cy * width + cx) * 4;
    const r = rgba[idx] ?? 0;
    const g = rgba[idx + 1] ?? 0;
    const b = rgba[idx + 2] ?? 0;
    return { r, g, b, y: 0.2126 * r + 0.7152 * g + 0.0722 * b, count: 1 };
  }

  const r = sumR / count;
  const g = sumG / count;
  const b = sumB / count;
  return {
    r,
    g,
    b,
    y: 0.2126 * r + 0.7152 * g + 0.0722 * b,
    count,
  };
}

export class CheekTracker {
  private landmarker: FaceLandmarkerLike | null;
  private delegate: "GPU" | "CPU" | null = null;
  private sampleCanvas: HTMLCanvasElement | null = null;
  private sampleCtx: CanvasRenderingContext2D | null = null;
  private lastDetectTimestampMs = 0;
  private sharedLandmarker = false;

  private readonly visionEsmUrl: string;
  private readonly wasmUrl: string;
  private readonly modelAssetPath: string;
  private readonly maxSampleWidth: number;
  private readonly sampleStride: number;

  constructor(options: CheekTrackerOptions = {}) {
    this.landmarker = options.landmarker ?? null;
    this.visionEsmUrl = options.visionEsmUrl ?? DEFAULT_VISION_ESM_URL;
    this.wasmUrl = options.wasmUrl ?? DEFAULT_VISION_WASM_URL;
    this.modelAssetPath = options.modelAssetPath ?? DEFAULT_FACE_LANDMARKER_MODEL_URL;
    this.maxSampleWidth = options.maxSampleWidth ?? 320;
    this.sampleStride = options.sampleStride ?? 2;
  }

  getDelegate(): "GPU" | "CPU" | null {
    return this.delegate;
  }

  isReady(): boolean {
    return this.landmarker !== null;
  }

  /** Uses the page-wide shared landmarker (see preloadFaceLandmarker), loading it if needed. */
  async init(onStatus?: (message: string) => void): Promise<"GPU" | "CPU"> {
    if (this.landmarker) {
      return this.delegate ?? "GPU";
    }
    const loaded = await preloadFaceLandmarker(
      { visionEsmUrl: this.visionEsmUrl, wasmUrl: this.wasmUrl, modelAssetPath: this.modelAssetPath },
      onStatus,
    );
    this.landmarker = loaded.landmarker;
    this.delegate = loaded.delegate;
    this.sharedLandmarker = true;
    onStatus?.(`MediaPipe ready (${loaded.delegate})`);
    return loaded.delegate;
  }

  /**
   * Runs MediaPipe FaceLandmarker on one video frame and extracts Left/Right cheek mean RGB
   * and chromaticity C = (R - B) / (R + B + 1).
   */
  processFrame(
    videoEl: HTMLVideoElement,
    timestampMs: number = performance.now(),
  ): CheekFrameResult | null {
    if (!this.landmarker || !videoEl || videoEl.readyState < 2 || videoEl.videoWidth === 0) {
      return null;
    }

    // MediaPipe VIDEO mode requires strictly monotonically increasing timestamps.
    const detectTs = Math.max(timestampMs, this.lastDetectTimestampMs + 1);
    this.lastDetectTimestampMs = detectTs;

    const result = this.landmarker.detectForVideo(videoEl, detectTs);
    if (!result.faceLandmarks || result.faceLandmarks.length === 0) {
      return {
        faceDetected: false,
        leftPolyNorm: null,
        rightPolyNorm: null,
        noseLineNorm: null,
        leftRgb: null,
        rightRgb: null,
        cL: 0,
        cR: 0,
        d: 0,
      };
    }

    const lm = result.faceLandmarks[0];
    const polyA = CHEEK_POLYGON_LEFT.map((i) => ({ x: lm[i].x, y: lm[i].y }));
    const polyB = CHEEK_POLYGON_RIGHT.map((i) => ({ x: lm[i].x, y: lm[i].y }));
    const noseLine = NOSE_BRIDGE_INDICES.map((i) => ({ x: lm[i].x, y: lm[i].y }));

    // Guarantee leftPolyNorm is the cheek facing Screen Left (larger x in raw unmirrored camera frame).
    const avgXA = polyA.reduce((s, p) => s + p.x, 0) / polyA.length;
    const avgXB = polyB.reduce((s, p) => s + p.x, 0) / polyB.length;
    const leftPolyNorm = avgXA >= avgXB ? polyA : polyB;
    const rightPolyNorm = avgXA >= avgXB ? polyB : polyA;

    const targetW = Math.min(this.maxSampleWidth, videoEl.videoWidth);
    const scale = targetW / videoEl.videoWidth;
    const targetH = Math.max(1, Math.round(videoEl.videoHeight * scale));

    if (!this.sampleCanvas) {
      this.sampleCanvas = document.createElement("canvas");
      this.sampleCtx = this.sampleCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (!this.sampleCtx) return null;

    if (this.sampleCanvas.width !== targetW || this.sampleCanvas.height !== targetH) {
      this.sampleCanvas.width = targetW;
      this.sampleCanvas.height = targetH;
    }

    this.sampleCtx.drawImage(videoEl, 0, 0, targetW, targetH);
    const imgData = this.sampleCtx.getImageData(0, 0, targetW, targetH);

    const toPx = (poly: readonly Point2D[]) =>
      poly.map((p) => ({ x: p.x * targetW, y: p.y * targetH }));

    const leftRgb = samplePolygonRgb(
      imgData.data,
      targetW,
      targetH,
      toPx(leftPolyNorm),
      this.sampleStride,
    );
    const rightRgb = samplePolygonRgb(
      imgData.data,
      targetW,
      targetH,
      toPx(rightPolyNorm),
      this.sampleStride,
    );

    const foreheadRgb = samplePolygonRgb(
      imgData.data,
      targetW,
      targetH,
      toPx(FOREHEAD_POLYGON.map((i) => ({ x: lm[i].x, y: lm[i].y }))),
      this.sampleStride,
    );

    const cL = computeChromaticity(leftRgb.r, leftRgb.b);
    const cR = computeChromaticity(rightRgb.r, rightRgb.b);
    const d = cL - cR;

    return {
      faceDetected: true,
      leftPolyNorm,
      rightPolyNorm,
      noseLineNorm: noseLine,
      leftRgb,
      rightRgb,
      foreheadRgb,
      faceOutlineNorm: {
        sideA: { x: lm[234].x, y: lm[234].y },
        sideB: { x: lm[454].x, y: lm[454].y },
        top: { x: lm[10].x, y: lm[10].y },
        chin: { x: lm[152].x, y: lm[152].y },
        nose: { x: lm[1].x, y: lm[1].y },
      },
      cL,
      cR,
      d,
    };
  }

  /** Detaches from the landmarker. A shared (preloaded) landmarker stays alive for the next tracker. */
  close(): void {
    if (!this.sharedLandmarker) this.landmarker?.close?.();
    this.landmarker = null;
    this.delegate = null;
    this.sharedLandmarker = false;
  }
}

export interface LoadedFaceLandmarker {
  landmarker: FaceLandmarkerLike;
  delegate: "GPU" | "CPU";
}

const sharedLandmarkers = new Map<string, Promise<LoadedFaceLandmarker>>();

async function loadFaceLandmarker(
  urls: Required<Pick<CheekTrackerOptions, "visionEsmUrl" | "wasmUrl" | "modelAssetPath">>,
  onStatus?: (message: string) => void,
): Promise<LoadedFaceLandmarker> {
  onStatus?.("Loading @mediapipe/tasks-vision...");
  // Absolute URL on purpose: Vite dev rewrites root-relative dynamic imports to `?import`, which
  // it refuses for files in /public. An absolute URL is left alone and the browser loads it as-is.
  const esmUrl = new URL(urls.visionEsmUrl, globalThis.location?.href ?? "http://localhost/").href;
  const visionModule = (await import(/* @vite-ignore */ esmUrl)) as VisionModuleLike;
  const { FilesetResolver, FaceLandmarker } = visionModule;

  onStatus?.("Initializing MediaPipe WASM...");
  const vision = await FilesetResolver.forVisionTasks(urls.wasmUrl);

  for (const delegate of ["GPU", "CPU"] as const) {
    try {
      onStatus?.(`Loading FaceLandmarker (${delegate})...`);
      const landmarker = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: urls.modelAssetPath,
          delegate,
        },
        runningMode: "VIDEO",
        numFaces: 1,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
        outputFaceBlendshapes: false,
        outputFacialTransformationMatrixes: false,
      });
      return { landmarker, delegate };
    } catch (err) {
      if (delegate === "CPU") throw err;
    }
  }
  throw new Error("Failed to initialize MediaPipe FaceLandmarker");
}

/**
 * Loads MediaPipe (ESM + WASM + model) once per page and caches the landmarker. Call it on page
 * mount (capture, gate) so pressing Start needs no further network, even with DevTools offline
 *. Failed loads are not cached, so a later call retries.
 */
export function preloadFaceLandmarker(
  options: Pick<CheekTrackerOptions, "visionEsmUrl" | "wasmUrl" | "modelAssetPath"> = {},
  onStatus?: (message: string) => void,
): Promise<LoadedFaceLandmarker> {
  const urls = {
    visionEsmUrl: options.visionEsmUrl ?? DEFAULT_VISION_ESM_URL,
    wasmUrl: options.wasmUrl ?? DEFAULT_VISION_WASM_URL,
    modelAssetPath: options.modelAssetPath ?? DEFAULT_FACE_LANDMARKER_MODEL_URL,
  };
  const key = `${urls.visionEsmUrl}|${urls.wasmUrl}|${urls.modelAssetPath}`;
  let p = sharedLandmarkers.get(key);
  if (!p) {
    p = loadFaceLandmarker(urls, onStatus);
    sharedLandmarkers.set(key, p);
    p.catch(() => sharedLandmarkers.delete(key));
  }
  return p;
}

/**
 * Draws the tracked cheek polygons & nose bridge onto a mirrored preview overlay canvas
 * (matches a CSS `scaleX(-1)` webcam `<video>` preview while keeping text readable).
 */
export function drawCheekOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  frameResult: CheekFrameResult | null,
  currentPolarity: FlashPolarity | null = null,
): void {
  ctx.clearRect(0, 0, width, height);
  if (!frameResult || !frameResult.faceDetected || !frameResult.leftPolyNorm || !frameResult.rightPolyNorm) {
    ctx.fillStyle = "rgba(255, 80, 80, 0.9)";
    ctx.font = "600 13px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText("NO FACE LOCK", 10, 22);
    return;
  }

  const mapPt = (p: Point2D) => ({ x: (1 - p.x) * width, y: p.y * height });

  const leftColor =
    currentPolarity === "left_red_right_cyan"
      ? "rgba(255, 65, 65, 0.95)"
      : currentPolarity === "left_cyan_right_red"
        ? "rgba(0, 235, 255, 0.95)"
        : "rgba(255, 190, 90, 0.9)";

  const rightColor =
    currentPolarity === "left_red_right_cyan"
      ? "rgba(0, 235, 255, 0.95)"
      : currentPolarity === "left_cyan_right_red"
        ? "rgba(255, 65, 65, 0.95)"
        : "rgba(255, 190, 90, 0.9)";

  const drawPoly = (polyNorm: readonly Point2D[], stroke: string, label: string) => {
    const pts = polyNorm.map(mapPt);
    ctx.beginPath();
    pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.closePath();
    ctx.fillStyle = stroke.replace("0.95", "0.25").replace("0.9", "0.25");
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.stroke();

    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    ctx.fillStyle = "#ffffff";
    ctx.font = "700 11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.fillText(label, cx, cy + 4);
    ctx.textAlign = "start";
  };

  if (frameResult.noseLineNorm) {
    const nPts = frameResult.noseLineNorm.map(mapPt);
    ctx.beginPath();
    nPts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.strokeStyle = "rgba(255, 255, 255, 0.45)";
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  drawPoly(frameResult.leftPolyNorm, leftColor, "L-CHEEK");
  drawPoly(frameResult.rightPolyNorm, rightColor, "R-CHEEK");
}

/** After switching a stale manual exposure back to automatic, auto-exposure needs about this long to converge. */
export const RESET_SETTLE_MS = 1000;
/** Upper bound on waiting for the reset before a track is stopped anyway: the camera must never stay on. */
export const RELEASE_MAX_WAIT_MS = 500;

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * put AE/AWB back to automatic. Windows webcam drivers keep a manual exposure / white balance set through
 * `applyConstraints` after the track stops, so the next session started dark. Call right after `getUserMedia`
 * (waits `settleMs` only when the camera still reported a manual mode) and before stopping (see `stopCameraTracks`).
 * Returns whether a manual mode was found.
 */
export async function resetCameraControls(
  track: MediaStreamTrack,
  opts: { settleMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<boolean> {
  try {
    const caps = (track.getCapabilities?.() ?? {}) as Record<string, unknown>;
    const settings = (track.getSettings?.() ?? {}) as Record<string, unknown>;
    const auto: Record<string, unknown> = {};
    if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes("continuous")) auto.exposureMode = "continuous";
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes("continuous")) auto.whiteBalanceMode = "continuous";
    if (Object.keys(auto).length === 0) return false;
    const wasManual = settings.exposureMode === "manual" || settings.whiteBalanceMode === "manual";
    await track.applyConstraints({ advanced: [auto as MediaTrackConstraintSet] });
    if (wasManual && (opts.settleMs ?? RESET_SETTLE_MS) > 0) await (opts.sleep ?? wait)(opts.settleMs ?? RESET_SETTLE_MS);
    return wasManual;
  } catch {
    return false;
  }
}

/** Stops every track of the stream; video tracks first go back to automatic AE/AWB (bounded wait, T59). */
export async function stopCameraTracks(stream: MediaStream, maxWaitMs: number = RELEASE_MAX_WAIT_MS): Promise<void> {
  await Promise.all(
    stream.getTracks().map(async (t) => {
      if (t.kind === "video" && t.readyState !== "ended") {
        await Promise.race([resetCameraControls(t, { settleMs: 0 }), wait(maxWaitMs)]);
      }
      t.stop();
    }),
  );
}

let centreCanvas: HTMLCanvasElement | null = null;
/** Mean luma of the middle half of the video frame (where the face is); null before the first frame. */
export function videoCentreLuma(video: HTMLVideoElement): number | null {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) return null;
  try {
    centreCanvas ??= document.createElement("canvas");
    centreCanvas.width = 32;
    centreCanvas.height = 24;
    const ctx = centreCanvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(video, w * 0.25, h * 0.25, w * 0.5, h * 0.5, 0, 0, 32, 24);
    return meanLuma(ctx.getImageData(0, 0, 32, 24).data);
  } catch {
    return null;
  }
}

/**
 * start-time exposure for /record and /capture. Reset to automatic, let auto-exposure converge on the live
 * scene (`RESET_SETTLE_MS`), then lock with the darkening guard. Locking right after the reset pinned an
 * unconverged / wrong driver exposure on PC webcams and the whole recording came out dark.
 */
export async function settleAndLockCamera(
  track: MediaStreamTrack,
  video: HTMLVideoElement,
  opts: { settleMs?: number; sleep?: (ms: number) => Promise<void>; measureLuma?: () => number | null } = {},
): Promise<{ locked: string[]; supported: boolean; reverted?: boolean }> {
  const sleep = opts.sleep ?? wait;
  await resetCameraControls(track, { settleMs: 0 });
  await sleep(opts.settleMs ?? RESET_SETTLE_MS);
  return tryLockCameraControls(track, { measureLuma: opts.measureLuma ?? (() => videoCentreLuma(video)), sleep });
}

/** A lock that darkens the frame below this share of its pre-lock luma is undone (D-030 #6: dark face on Android). */
export const LOCK_MAX_LUMA_DROP = 0.35;
/** Time for the locked exposure to reach the frames before the after-lock luma is read. */
export const LOCK_SETTLE_MS = 300;

const positive = (v: unknown): v is number => typeof v === "number" && v > 0;

/**
 * Best-effort camera Auto-Exposure & Auto-White-Balance lock (gracefully ignored if unsupported).
 *
 * Android Chrome implements manual exposure as Camera2 AE off, so exposure time AND sensor ISO become manual:
 * an unpinned value falls back to a device default (short exposure / low ISO) and the face goes dark. So AE is
 * locked only with the current `exposureTime` pinned, plus the current `iso` when the camera exposes ISO; AWB
 * pins the current `colorTemperature` when known. With `measureLuma`, the lock is checked: if the frame got more
 * than `LOCK_MAX_LUMA_DROP` darker it goes back to continuous AE/AWB (`reverted`).
 */
export async function tryLockCameraControls(
  videoTrack: MediaStreamTrack,
  opts: { measureLuma?: () => number | null; settleMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ locked: string[]; supported: boolean; reverted?: boolean }> {
  try {
    const caps = videoTrack.getCapabilities?.() as Record<string, unknown> | undefined;
    if (!caps) return { locked: [], supported: false };
    const settings = (videoTrack.getSettings?.() ?? {}) as Record<string, unknown>;

    const advanced: Record<string, unknown> = {};
    const locked: string[] = [];
    const hasIso = caps.iso !== undefined;
    if (
      Array.isArray(caps.exposureMode) &&
      caps.exposureMode.includes("manual") &&
      positive(settings.exposureTime) &&
      (!hasIso || positive(settings.iso))
    ) {
      advanced.exposureMode = "manual";
      advanced.exposureTime = settings.exposureTime;
      if (hasIso) advanced.iso = settings.iso;
      locked.push("AE");
    }
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes("manual")) {
      advanced.whiteBalanceMode = "manual";
      if (positive(settings.colorTemperature)) advanced.colorTemperature = settings.colorTemperature;
      locked.push("AWB");
    }
    if (locked.length === 0) return { locked: [], supported: false };

    const before = opts.measureLuma?.() ?? null;
    await videoTrack.applyConstraints({ advanced: [advanced as MediaTrackConstraintSet] });
    if (before === null || before <= 0 || !opts.measureLuma) return { locked, supported: true };

    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    await sleep(opts.settleMs ?? LOCK_SETTLE_MS);
    const after = opts.measureLuma();
    if (after !== null && after < before * (1 - LOCK_MAX_LUMA_DROP)) {
      const back: Record<string, unknown> = {};
      if (advanced.exposureMode) back.exposureMode = "continuous";
      if (advanced.whiteBalanceMode) back.whiteBalanceMode = "continuous";
      await videoTrack.applyConstraints({ advanced: [back as MediaTrackConstraintSet] });
      return { locked: [], supported: true, reverted: true };
    }
    return { locked, supported: true };
  } catch {
    return { locked: [], supported: false };
  }
}
