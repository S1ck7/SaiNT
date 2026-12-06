/*
 * guided CAPTCHA: pure helpers the browser uses to decide when each guided step may continue.
 * No DOM, no thresholds hidden in UI code. Every number is a named constant with the reason next to it.
 * These are UX gates only: the server never trusts them and re-scores everything it receives.
 */
import { goertzelPower } from "./acoustic";
import type { CheekFrameResult, CheekRgbSample } from "./cheekTracker";

// ---------------------------------------------------------------- light

/**
 * Face luma (Rec.709 on the 0-255 camera pixels) needed. T62: 70 failed a clearly bright PC webcam (auto-exposure keeps
 * skin around 50-70, darker skin lower, and the full-screen white makes AE darken the frame); 45 still flags a really
 * dark room (screen-lit face ~20-35) while the red/cyan change stays above camera noise.
 */
export const LIGHT_MIN_FACE_Y = 45;
/** Per-frame smoothing of the light level, so one noisy / auto-exposure frame below the line doesn't restart the hold. */
export const LIGHT_SMOOTHING = 0.3;
/** The face must stay lit this long, so one bright frame (auto-exposure swing) doesn't count. */
export const LIGHT_HOLD_MS = 500;

/** Mean luma of the tracked skin (both cheeks + forehead, weighted by pixel count); null without a face. */
export function faceLightLevel(frame: CheekFrameResult | null): number | null {
  if (!frame?.faceDetected) return null;
  const parts = [frame.leftRgb, frame.rightRgb, frame.foreheadRgb].filter(
    (s): s is CheekRgbSample => !!s && s.count > 0 && Number.isFinite(s.y),
  );
  const n = parts.reduce((a, s) => a + s.count, 0);
  return n > 0 ? parts.reduce((a, s) => a + s.y * s.count, 0) / n : null;
}

/** Mean luma of an RGBA pixel buffer (a small downscaled copy of the frame centre). */
export function meanLuma(rgba: ArrayLike<number>): number | null {
  const px = Math.floor(rgba.length / 4);
  if (px === 0) return null;
  let sum = 0;
  for (let i = 0; i < px; i++) {
    sum += 0.2126 * rgba[i * 4]! + 0.7152 * rgba[i * 4 + 1]! + 0.0722 * rgba[i * 4 + 2]!;
  }
  return sum / px;
}

export type LightStatus = "dark" | "ok";
export const assessLight = (luma: number | null): LightStatus =>
  luma !== null && luma >= LIGHT_MIN_FACE_Y ? "ok" : "dark";

// ---------------------------------------------------------------- face position

export type FacePositionStatus = "searching" | "too-far" | "too-close" | "off-center" | "ok";

/**
 * Width of the tracked cheek region as a share of the frame width. Laptop at arm's length ≈ 0.15,
 * phone at ~35 cm ≈ 0.3. Below 0.12 the face is ~80 cm+ from a laptop: too little screen light reaches it.
 */
export const FACE_MIN_WIDTH = 0.12;
/** Above 0.55 the cheeks start leaving the frame on head movement and tracking becomes unstable. */
export const FACE_MAX_WIDTH = 0.55;
/** Face centre may sit this far from the frame centre (x): beyond it one cheek gets less flash light. */
export const FACE_MAX_OFFSET_X = 0.15;
/** Vertical allowance is a bit larger: people naturally hold phones low and laptops tilt. */
export const FACE_MAX_OFFSET_Y = 0.2;
/** Cheeks sit slightly below the face centre, so "centred" means a cheek centre a bit below 0.5. */
export const FACE_TARGET_Y = 0.52;
/** The face must stay inside the oval this long before the flash, so a face passing through doesn't count. */
export const FACE_HOLD_MS = 1000;

// Oval on the preview (FaceGuide: ellipse cx 120, cy 82, rx 56, ry 72 in a 240x180 viewBox), as shares of the preview box.
// Keep in sync with FaceGuide.tsx (D-030: bigger oval so the face sits closer to the screen).
export const OVAL_CX = 120 / 240;
export const OVAL_CY = 82 / 180;
export const OVAL_W = 112 / 240;
export const OVAL_H = 144 / 180;
/** Human-face oval height-to-width ratio (`ry / rx = 72 / 56`). */
export const OVAL_ASPECT_H_OVER_W = 72 / 56;
/** Preview box aspect (4:3, `object-cover`): the camera frame is cropped to it before the user sees it. */
export const PREVIEW_ASPECT = 4 / 3;
/** Face width (ear to ear) vs oval width: below 0.9 the face is too far (phone ~25 cm+, laptop ~40 cm+) for the flash colours to land on the skin. */
export const FACE_MIN_FILL = 0.9;
/** Above 1.25 the face spills well past the oval and cheeks leave the frame on small head moves. */
export const FACE_MAX_FILL = 1.25;
/** Face centre may sit this far from the oval centre (share of preview width / height). */
export const FACE_MAX_DX = 0.06;
export const FACE_MAX_DY = 0.08;
/** Nose tip must sit in the middle 24% between the face sides: a turned head lights one cheek only. */
export const FACE_MAX_YAW = 0.12;

export interface FaceGuideOval {
  /** Normalized oval centre x in [0, 1] of the preview box. */
  cx: number;
  /** Normalized oval centre y in [0, 1] of the preview box. */
  cy: number;
  /** Normalized oval width in [0, 1] of the preview box. */
  w: number;
  /** Normalized oval height in [0, 1] of the preview box. */
  h: number;
}

export interface PreviewBoxOptions {
  /** Rendered preview container aspect ratio (`width / height`). Defaults to `PREVIEW_ASPECT` (4:3). */
  previewAspect?: number;
  /** Drawn oval bounds in normalized preview coordinates. Defaults to the 4:3 card oval. */
  oval?: FaceGuideOval;
}

/**
 * Computes the responsive full-screen face oval for a viewport of `width x height` pixels.
 * Keeps the natural face proportion (`72 / 56`) while leaving generous side borders for the
 * gradient light panels across portrait phones and widescreen desktops.
 */
export function computeFullscreenOval(width: number, height: number): FaceGuideOval {
  if (!(width > 0) || !(height > 0)) {
    return { cx: OVAL_CX, cy: 0.46, w: OVAL_W, h: OVAL_H };
  }
  const ovalWpx = Math.min(width * 0.62, height * 0.4);
  const ovalHpx = ovalWpx * OVAL_ASPECT_H_OVER_W;
  return {
    cx: 0.5,
    cy: 0.46,
    w: ovalWpx / width,
    h: Math.min(0.64, ovalHpx / height),
  };
}

export interface FacePosition {
  status: FacePositionStatus;
  width: number; // share of frame width (preview width with an outline), 0 when no face
  cx: number;
  cy: number;
}

/**
 * Where the face sits on the user's preview. With the face outline (real MediaPipe) the camera frame is mapped
 * through the preview's `object-cover` crop (`videoAspect` = videoWidth / videoHeight) and checked against the
 * drawn oval: size, centre and head turn. Without an outline (mocks) the older cheek-span check is used.
 */
export function assessFacePosition(
  frame: CheekFrameResult | null,
  videoAspect: number = PREVIEW_ASPECT,
  preview?: PreviewBoxOptions,
): FacePosition {
  const o = frame?.faceDetected ? frame.faceOutlineNorm : null;
  if (o) {
    const previewAspect =
      preview?.previewAspect && preview.previewAspect > 0 ? preview.previewAspect : PREVIEW_ASPECT;
    const ovalCx = preview?.oval?.cx ?? OVAL_CX;
    const ovalCy = preview?.oval?.cy ?? OVAL_CY;
    const ovalW = preview?.oval?.w ?? OVAL_W;
    const ovalH = preview?.oval?.h ?? OVAL_H;
    const maxDx = (ovalW / OVAL_W) * FACE_MAX_DX;
    const maxDy = Math.max(0.055, (ovalH / OVAL_H) * FACE_MAX_DY);
    const sx = videoAspect > previewAspect ? videoAspect / previewAspect : 1; // wide frame: sides cropped
    const sy = videoAspect < previewAspect ? previewAspect / videoAspect : 1; // tall frame: top/bottom cropped
    const toX = (x: number) => 0.5 + (x - 0.5) * sx;
    const toY = (y: number) => 0.5 + (y - 0.5) * sy;
    const left = Math.min(toX(o.sideA.x), toX(o.sideB.x));
    const right = Math.max(toX(o.sideA.x), toX(o.sideB.x));
    const width = right - left;
    const cx = (left + right) / 2;
    const cy = (toY(o.top.y) + toY(o.chin.y)) / 2;
    const yaw = width > 0 ? Math.abs((toX(o.nose.x) - left) / width - 0.5) : 1;
    const fill = width / ovalW;
    const status: FacePositionStatus =
      fill < FACE_MIN_FILL
        ? "too-far"
        : fill > FACE_MAX_FILL
          ? "too-close"
          : Math.abs(cx - ovalCx) > maxDx || Math.abs(cy - ovalCy) > maxDy || yaw > FACE_MAX_YAW
            ? "off-center"
            : "ok";
    return { status, width, cx, cy };
  }
  const pts = frame?.faceDetected ? [...(frame.leftPolyNorm ?? []), ...(frame.rightPolyNorm ?? [])] : [];
  if (pts.length === 0) return { status: "searching", width: 0, cx: 0.5, cy: 0.5 };
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const width = maxX - minX;
  const cx = (minX + maxX) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const status: FacePositionStatus =
    width < FACE_MIN_WIDTH
      ? "too-far"
      : width > FACE_MAX_WIDTH
        ? "too-close"
        : Math.abs(cx - 0.5) > FACE_MAX_OFFSET_X || Math.abs(cy - FACE_TARGET_Y) > FACE_MAX_OFFSET_Y
          ? "off-center"
          : "ok";
  return { status, width, cx, cy };
}

// ---------------------------------------------------------------- test tone

/** Inside the chime band (2-4 kHz) so the sound step tests the same speaker->mic path as the chime. */
export const TEST_TONE_HZ = 2637;
export const TEST_TONE_MS = 400;
/** Analysis window: 40 ms resolves ~25 Hz, enough to separate the tone from the off-tone probes. */
const TONE_WINDOW_MS = 40;
/** Tone must beat the off-tone probes by 8x (9 dB): room noise is broadband, a tone is one line. */
export const TONE_MIN_RATIO = 8;
/** Absolute floor (≈ -57 dBFS sine): below it a "tone" is mic self-noise even if narrowband. */
export const TONE_MIN_POWER = 1e-6;
/** Must hold for 3 hops (~60 ms + window), much shorter than the 400 ms tone, longer than a click. */
const TONE_MIN_RUN = 3;

export interface ToneDetection {
  heard: boolean;
  ratio: number; // best tone / off-tone power ratio
  power: number; // best tone power
}

/** Was the test tone in this mic recording? Sliding Goertzel at the tone vs two off-tone probes. */
export function detectTestTone(
  pcm: ArrayLike<number>,
  sampleRate: number,
  freqHz: number = TEST_TONE_HZ,
): ToneDetection {
  const win = Math.round((TONE_WINDOW_MS / 1000) * sampleRate);
  const hop = Math.max(1, Math.round(win / 2));
  let run = 0;
  let heard = false;
  let bestRatio = 0;
  let bestPower = 0;
  for (let start = 0; start + win <= pcm.length; start += hop) {
    const p = goertzelPower(pcm, start, win, freqHz, sampleRate);
    const off = (goertzelPower(pcm, start, win, freqHz * 0.8, sampleRate) + goertzelPower(pcm, start, win, freqHz * 1.25, sampleRate)) / 2;
    const ratio = p / Math.max(off, 1e-12);
    const hit = p >= TONE_MIN_POWER && ratio >= TONE_MIN_RATIO;
    run = hit ? run + 1 : 0;
    if (run >= TONE_MIN_RUN) heard = true;
    if (p >= TONE_MIN_POWER && ratio > bestRatio) {
      bestRatio = ratio;
      bestPower = p;
    }
  }
  return { heard, ratio: bestRatio, power: bestPower };
}

/** Test tone samples (soft 20 ms ramps, no click), for playback and tests. */
export function synthesizeTestTone(sampleRate: number, gain = 0.3, freqHz = TEST_TONE_HZ, ms = TEST_TONE_MS): Float32Array {
  const n = Math.round((ms / 1000) * sampleRate);
  const ramp = Math.round(0.02 * sampleRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / ramp, (n - 1 - i) / ramp);
    out[i] = gain * env * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}
