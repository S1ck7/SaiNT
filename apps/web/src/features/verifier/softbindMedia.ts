import { CHUNK_MS, type ChunkProof } from "@hp/schema";
import { CheekTracker, type Point2D } from "@hp/liveness";
import {
  AUDIO_FFT_SIZE, AUDIO_SAMPLE_RATE, computeAudioPeakHash, computePcmAudioHash,
} from "@hp/core";
import { computeDHash } from "@hp/core";
import { MAX_FINGERPRINT_SECONDS, type SoftFingerprints } from "@hp/core";

const SAMPLE_AT_SECONDS = 0.45;
const FRAME_TIMEOUT_MS = 4000;

type Sample = { face: string; frame: string; audio: string };
type ChunkFingerprints = Pick<ChunkProof, "face_dhashes" | "frame_dhashes" | "audio_fingerprints">;

function sampleCanvas() {
  const canvas = document.createElement("canvas");
  canvas.width = 9;
  canvas.height = 8;
  return canvas.getContext("2d", { willReadFrequently: true });
}

function canvasHash(context: CanvasRenderingContext2D) {
  const rgba = context.getImageData(0, 0, 9, 8).data;
  const gray = new Float32Array(72);
  for (let index = 0; index < gray.length; index++) {
    const start = index * 4;
    gray[index] = rgba[start] * 0.299 + rgba[start + 1] * 0.587 + rgba[start + 2] * 0.114;
  }
  return Math.max(...gray) - Math.min(...gray) < 8 ? "" : computeDHash(gray);
}

function center(points: readonly Point2D[], video: HTMLVideoElement) {
  let x = 0;
  let y = 0;
  for (const point of points) {
    x += point.x * video.videoWidth;
    y += point.y * video.videoHeight;
  }
  return { x: x / points.length, y: y / points.length };
}

function sampleVideo(video: HTMLVideoElement, context: CanvasRenderingContext2D, tracker?: CheekTracker) {
  context.drawImage(video, 0, 0, 9, 8);
  const frame = canvasHash(context);
  let face = "";
  try {
    const result = tracker?.isReady() ? tracker.processFrame(video, performance.now()) : null;
    if (result?.leftPolyNorm?.length && result.rightPolyNorm?.length) {
      // The cheek centers provide a stable line to level the tracked face crop.
      const left = center(result.leftPolyNorm, video);
      const right = center(result.rightPolyNorm, video);
      const first = left.x < right.x ? left : right;
      const second = left.x < right.x ? right : left;
      const angle = Math.atan2(second.y - first.y, second.x - first.x);
      const size = Math.hypot(second.x - first.x, second.y - first.y) * 2;
      if (size >= 12) {
        context.clearRect(0, 0, 9, 8);
        context.save();
        try {
          context.translate(4.5, 5);
          context.scale(9 / size, 8 / size);
          context.rotate(-angle);
          context.translate(-(first.x + second.x) / 2, -(first.y + second.y) / 2);
          context.drawImage(video, 0, 0);
          face = canvasHash(context);
        } finally {
          context.restore();
        }
      }
    }
  } catch {
    // Full-frame fingerprints remain available if the tracker cannot run.
  }
  return { face, frame };
}

function startTracker() {
  const tracker = new CheekTracker();
  const ready = tracker.init().catch(() => undefined);
  return { tracker, ready, close: () => void ready.then(() => tracker.close()) };
}

function waitForVideo(video: HTMLVideoElement, event: "loadeddata" | "seeked", start: () => void) {
  return new Promise<void>((resolve, reject) => {
    const done = (error?: Error) => {
      clearTimeout(timer);
      video.removeEventListener(event, complete);
      video.removeEventListener("error", failure);
      if (error) reject(error);
      else resolve();
    };
    const complete = () => done();
    const failure = () => done(new Error("Cannot decode video for fingerprinting"));
    const timer = setTimeout(failure, FRAME_TIMEOUT_MS);
    video.addEventListener(event, complete);
    video.addEventListener("error", failure);
    try {
      start();
    } catch (error) {
      done(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function decodeAudio(bytes: Uint8Array) {
  try {
    const context = new OfflineAudioContext(1, AUDIO_SAMPLE_RATE, AUDIO_SAMPLE_RATE);
    return (await context.decodeAudioData(new Uint8Array(bytes).buffer)).getChannelData(0);
  } catch {
    return undefined;
  }
}

export async function collectFileFingerprints(bytes: Uint8Array, includeFaces = false): Promise<SoftFingerprints> {
  const fingerprints: SoftFingerprints = { face_dhashes: [], frame_dhashes: [], audio_fingerprints: [] };
  const canvas = sampleCanvas();
  if (!canvas) return fingerprints;

  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "video/mp4" }));
  const video = document.createElement("video");
  video.preload = "auto";
  video.muted = true;
  const face = includeFaces ? startTracker() : undefined;
  const audio = decodeAudio(bytes);

  try {
    await waitForVideo(video, "loadeddata", () => { video.src = url; });
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) return fingerprints;
    const count = Math.min(MAX_FINGERPRINT_SECONDS, Math.ceil(duration));
    const samples = await audio;
    if (face) await Promise.race([face.ready, new Promise<void>((resolve) => setTimeout(resolve, 2000))]);
    for (let second = 0; second < count; second++) {
      const time = Math.min(second + SAMPLE_AT_SECONDS, Math.max(second, duration - 0.08));
      if (Math.abs(video.currentTime - time) > 0.001) {
        await waitForVideo(video, "seeked", () => { video.currentTime = time; });
      }
      const result = sampleVideo(video, canvas, face?.tracker);
      fingerprints.face_dhashes.push(result.face);
      fingerprints.frame_dhashes.push(result.frame);
      const audioStart = Math.round(time * AUDIO_SAMPLE_RATE) - AUDIO_FFT_SIZE;
      fingerprints.audio_fingerprints.push(samples ? computePcmAudioHash(samples, audioStart) : "");
    }
    return fingerprints;
  } finally {
    face?.close();
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

export function startCaptureFingerprints(stream: MediaStream) {
  if (typeof document === "undefined") return undefined;
  const canvas = sampleCanvas();
  if (!canvas) return undefined;
  const video = document.createElement("video");
  if (typeof video.requestVideoFrameCallback !== "function") return undefined;
  const samples = new Map<number, Sample>();
  const face = startTracker();
  const fft = new Float32Array(AUDIO_FFT_SIZE / 2);
  const liveFft = new Float32Array(4096 / 2);
  let micContext: AudioContext | undefined;
  let analyser: AnalyserNode | undefined;
  let firstTime: number | undefined;
  let closed = false;
  let callbackId = 0;

  if (stream.getAudioTracks().length) {
    try {
      micContext = new AudioContext();
      analyser = micContext.createAnalyser();
      analyser.fftSize = liveFft.length * 2;
      analyser.smoothingTimeConstant = 0;
      micContext.createMediaStreamSource(stream).connect(analyser);
      const mute = micContext.createGain();
      mute.gain.value = 0;
      analyser.connect(mute).connect(micContext.destination);
      void micContext.resume().catch(() => {});
    } catch {
      analyser = undefined;
    }
  }

  function tick(_now: number, metadata: VideoFrameCallbackMetadata) {
    firstTime ??= metadata.mediaTime;
    const elapsed = metadata.mediaTime - firstTime;
    const second = Math.floor(elapsed);
    if (second < MAX_FINGERPRINT_SECONDS && elapsed >= second + SAMPLE_AT_SECONDS && !samples.has(second)) {
      try {
        const image = sampleVideo(video, canvas!, face.tracker);
        let audio = "";
        if (analyser && micContext) {
          analyser.getFloatFrequencyData(liveFft);
          const ratio = AUDIO_SAMPLE_RATE * analyser.fftSize / (micContext.sampleRate * AUDIO_FFT_SIZE);
          for (let bin = 0; bin < fft.length; bin++) {
            fft[bin] = liveFft[Math.round(bin * ratio)] ?? -Infinity;
          }
          audio = computeAudioPeakHash(fft);
        }
        samples.set(second, { ...image, audio });
      } catch {
        // Fingerprint sampling must never interrupt the recording or its hashes.
      }
    }
    if (!closed) callbackId = video.requestVideoFrameCallback(tick);
  }

  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  void video.play().then(() => {
    if (!closed) callbackId = video.requestVideoFrameCallback(tick);
  }).catch(() => {});

  return {
    chunk(index: number): ChunkFingerprints {
      const count = CHUNK_MS / 1000;
      const seconds = Array.from({ length: count }, (_unused, offset) => samples.get(index * count + offset));
      if (!seconds.some(Boolean)) return {};
      return {
        face_dhashes: seconds.map((sample) => sample?.face ?? ""),
        frame_dhashes: seconds.map((sample) => sample?.frame ?? ""),
        audio_fingerprints: seconds.map((sample) => sample?.audio ?? ""),
      };
    },
    close() {
      if (closed) return;
      closed = true;
      video.cancelVideoFrameCallback(callbackId);
      video.pause();
      video.srcObject = null;
      face.close();
      if (micContext) void micContext.close().catch(() => {});
    },
  };
}
