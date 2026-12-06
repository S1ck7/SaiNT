import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { DEFAULT_VISION_ESM_URL } from "../packages/liveness/src/cheekTracker";

const MEDIA_DIR = join(tmpdir(), "hp2080-e2e-media");

export interface FakeMediaFiles {
  brightVideoPath: string;
  darkVideoPath: string;
  toneAudioPath: string;
}

/**
 * Generates a small looping YUV4MPEG2 (.y4m) clip of uniform luma `yValue` (0..255).
 * Chromium's `--use-file-for-fake-video-capture` loops .y4m clips indefinitely and avoids
 * Windows Chromium's built-in 2x2 black fake camera track-end issue (see T49 Notes).
 */
function buildUniformY4m(width: number, height: number, fps: number, frames: number, yValue: number): Buffer {
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F${fps}:1 Ip A1:1 C420\n`, "ascii");
  const frameHeader = Buffer.from("FRAME\n", "ascii");
  const ySize = width * height;
  const uvSize = (width / 2) * (height / 2);
  const framePayload = Buffer.allocUnsafe(frameHeader.length + ySize + uvSize * 2);
  frameHeader.copy(framePayload, 0);
  framePayload.fill(yValue, frameHeader.length, frameHeader.length + ySize);
  framePayload.fill(128, frameHeader.length + ySize);

  const chunks: Buffer[] = [header];
  for (let i = 0; i < frames; i++) {
    chunks.push(framePayload);
  }
  return Buffer.concat(chunks);
}

/**
 * Generates a 16-bit mono PCM WAV looping a 2637 Hz test tone (400 ms on, 600 ms off),
 * matching `TEST_TONE_HZ` / `TEST_TONE_MS` in `packages/liveness/src/guide.ts` so the
 * combined check hears the tone on its first 1.6 s listening window.
 */
function buildTestToneWav(sampleRate = 48_000, freqHz = 2637, toneMs = 400, totalMs = 1000): Buffer {
  const numSamples = Math.round((totalMs / 1000) * sampleRate);
  const toneSamples = Math.round((toneMs / 1000) * sampleRate);
  const rampSamples = Math.round(0.02 * sampleRate);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < toneSamples; i++) {
    const env = Math.min(1, i / rampSamples, (toneSamples - 1 - i) / rampSamples);
    const sample = 0.35 * env * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
    buf.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }
  return buf;
}

/**
 * Idempotently writes deterministic fake video (.y4m) and audio (.wav) files into OS tmpdir
 * (outside Playwright's `outputDir` so runner cleanup never deletes them and git stays clean).
 */
export function ensureFakeMediaFiles(): FakeMediaFiles {
  mkdirSync(MEDIA_DIR, { recursive: true });
  const brightVideoPath = join(MEDIA_DIR, "bright-y180-320x240-30fps.y4m");
  const darkVideoPath = join(MEDIA_DIR, "dark-y25-320x240-30fps.y4m");
  const toneAudioPath = join(MEDIA_DIR, "tone-2637hz-48k.wav");

  if (!existsSync(brightVideoPath)) {
    writeFileSync(brightVideoPath, buildUniformY4m(320, 240, 30, 30, 180));
  }
  if (!existsSync(darkVideoPath)) {
    writeFileSync(darkVideoPath, buildUniformY4m(320, 240, 30, 30, 25));
  }
  if (!existsSync(toneAudioPath)) {
    writeFileSync(toneAudioPath, buildTestToneWav());
  }

  return { brightVideoPath, darkVideoPath, toneAudioPath };
}

export function fakeMediaChromiumArgs(opts: { darkVideo?: boolean; withToneAudio?: boolean } = {}): string[] {
  const files = ensureFakeMediaFiles();
  const videoPath = opts.darkVideo ? files.darkVideoPath : files.brightVideoPath;
  const args = [
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-video-capture=${videoPath}`,
    "--disable-features=MediaFoundationVideoCapture",
    "--disable-accelerated-video-encode",
    "--disable-gpu",
  ];
  if (opts.withToneAudio !== false) {
    args.push(`--use-file-for-fake-audio-capture=${files.toneAudioPath}`);
  }
  return args;
}

export interface GuidedStepTrace {
  steps: string[];
  tiltAttempts: number[];
  tiltPassedSeen: boolean;
}

/**
 * Installs a lightweight MutationObserver via `addInitScript` to capture every guided step
 * (`data-step`), tilt attempt (`data-attempt`), and early tilt pass (`data-passed="true"`),
 * even for brief transitions (like the 700 ms "Tilt confirmed" banner).
 */
export async function installStepTracker(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const trace = {
      steps: [] as string[],
      tiltAttempts: [] as number[],
      tiltPassedSeen: false,
    };
    (window as unknown as { __hpE2eTrace?: typeof trace }).__hpE2eTrace = trace;

    const record = () => {
      const dialog = document.querySelector('[role="dialog"][data-step]');
      const step = dialog?.getAttribute("data-step");
      if (step && trace.steps[trace.steps.length - 1] !== step) {
        trace.steps.push(step);
      }
      const tilt = document.querySelector('[data-testid="tilt-step"]');
      if (tilt) {
        const attempt = Number(tilt.getAttribute("data-attempt") ?? "0");
        if (attempt > 0 && trace.tiltAttempts[trace.tiltAttempts.length - 1] !== attempt) {
          trace.tiltAttempts.push(attempt);
        }
        if (tilt.getAttribute("data-passed") === "true") {
          trace.tiltPassedSeen = true;
        }
      }
    };

    const startObserver = () => {
      record();
      const observer = new MutationObserver(record);
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["data-step", "data-attempt", "data-passed"],
      });
    };

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", startObserver, { once: true });
    } else {
      startObserver();
    }
  });
}

export async function readStepTrace(page: Page): Promise<GuidedStepTrace> {
  return page.evaluate(() => {
    const trace = (window as unknown as { __hpE2eTrace?: GuidedStepTrace }).__hpE2eTrace;
    return trace ?? { steps: [], tiltAttempts: [], tiltPassedSeen: false };
  });
}

/**
 * Same-origin Playwright route stub for `/mediapipe/vision_bundle.mjs`.
 * Lets E2E tests exercise the real `assessFacePosition` + client/server `scoreMotion` math
 * with deterministic synthetic 478-point face landmarks without touching app production code:
 * - `"still"`: centered stationary face (`cx=0.50, cy=0.52`, width 0.26) -> passes face guide,
 *   fails tilt correlation (`motion_without_face`) when the phone tilts.
 * - `"tilt-correlated"`: face center oscillates at 0.5 Hz in lockstep with mocked
 *   `DeviceMotionEvent` (`gamma = 35*cos(pi*t)`, `beta = 25*cos(pi*t)`) so `scoreMotion`
 *   passes early (~3 s, r > 0.95) on attempt 1 while staying inside the face-guide oval.
 */
export async function installSyntheticFaceTracker(
  page: Page,
  mode: "still" | "tilt-correlated",
): Promise<void> {
  const isCorrelated = mode === "tilt-correlated";
  const moduleSource = `
const LEFT = [347, 330, 266, 425, 411, 352];
const RIGHT = [118, 101, 36, 205, 187, 123];
const NOSE = [168, 6, 197, 195, 5, 4];
const FOREHEAD = [109, 10, 338, 337, 151, 108];

function makeLandmarks(cx, cy) {
  const pts = Array.from({ length: 478 }, () => ({ x: cx, y: cy, z: 0 }));
  const leftOffsets = [
    [0.08, -0.02], [0.10, -0.02], [0.13, 0.00],
    [0.12, 0.03], [0.09, 0.03], [0.07, 0.01],
  ];
  const rightOffsets = [
    [-0.08, -0.02], [-0.10, -0.02], [-0.13, 0.00],
    [-0.12, 0.03], [-0.09, 0.03], [-0.07, 0.01],
  ];
  const noseOffsets = [
    [0, -0.08], [0, -0.06], [0, -0.04],
    [0, -0.02], [0, 0.00], [0, 0.02],
  ];
  const foreheadOffsets = [
    [-0.04, -0.18], [0.00, -0.19], [0.04, -0.18],
    [0.04, -0.14], [0.00, -0.14], [-0.04, -0.14],
  ];
  LEFT.forEach((idx, i) => { pts[idx] = { x: cx + leftOffsets[i][0], y: cy + leftOffsets[i][1], z: 0 }; });
  RIGHT.forEach((idx, i) => { pts[idx] = { x: cx + rightOffsets[i][0], y: cy + rightOffsets[i][1], z: 0 }; });
  NOSE.forEach((idx, i) => { pts[idx] = { x: cx + noseOffsets[i][0], y: cy + noseOffsets[i][1], z: 0 }; });
  FOREHEAD.forEach((idx, i) => { pts[idx] = { x: cx + foreheadOffsets[i][0], y: cy + foreheadOffsets[i][1], z: 0 }; });
  // Face outline for the oval check: sides 234/454 sized to ~1.03 of the full-screen oval of THIS viewport
  // (computeFullscreenOval), through the object-cover crop of the 4:3 fake camera; chin 152, nose tip 1.
  const vw = window.innerWidth, vh = window.innerHeight, va = 4 / 3;
  const sx = va > vw / vh ? va / (vw / vh) : 1;
  const half = (Math.min(vw * 0.62, vh * 0.4) / vw) * 1.03 / 2 / sx;
  pts[234] = { x: cx + half, y: cy, z: 0 };
  pts[454] = { x: cx - half, y: cy, z: 0 };
  pts[152] = { x: cx, y: cy + 0.15, z: 0 };
  pts[1] = { x: cx, y: cy, z: 0 };
  return pts;
}

export const FilesetResolver = {
  async forVisionTasks() {
    return {};
  },
};

export const FaceLandmarker = {
  async createFromOptions() {
    return {
      detectForVideo() {
        const tSec = performance.now() / 1000;
        const omega = Math.PI; // 0.5 Hz
        // The head only moves during the tilt step: the strict face step needs it held inside the oval.
        const moving = ${isCorrelated ? "document.querySelector('[data-step=\"tilt\"]') !== null" : "false"};
        const cx = moving ? 0.50 + 0.08 * Math.sin(omega * tSec) : 0.50;
        const cy = moving ? 0.52 + 0.06 * Math.sin(omega * tSec) : 0.52;
        return { faceLandmarks: [makeLandmarks(cx, cy)] };
      },
      close() {},
    };
  },
};
`;

  await page.route(
    (url) => url.pathname === DEFAULT_VISION_ESM_URL,
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/javascript; charset=utf-8",
        body: moduleSource,
      });
    },
  );
}
