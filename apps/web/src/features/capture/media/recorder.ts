/**
 * WebCodecs -> 2.0s fMP4 fragment recorder for Humanity Protocol 2080.
 *
 * Encodes a browser `MediaStream` (video + optional audio) into H.264 Baseline
 * AVCC (`avc1.42001f` fallback ladder, `latencyMode: "realtime"`, forced IDR
 * keyframe every `chunkMs` = 2000ms) and AAC-LC (`mp4a.40.2`, Opus fallback),
 * muxing each chunk into one self-contained `moof + mdat` fragment pair.
 *
 * Strictly media-only: no UI, no SHA-256 hashing, no network calls.
 * Callers (Capture Studio, T08) hash each fragment's `bytes` as it arrives in
 * `onFragment`, then append the signed `uuid` box to the full `.mp4` returned
 * by `stop()`.
 */

import { CHUNK_MS } from "@hp/schema";
import {
  Fmp4Muxer,
  type AudioMuxCodec,
  type NormalizedAudioTrackConfig,
} from "./fmp4Muxer";

const VIDEO_TIMESCALE = 90000;
const VIDEO_CODEC_CANDIDATES = [
  "avc1.42001f", // Baseline L3.1 (no B-frames)
  "avc1.42E01F", // Constrained Baseline L3.1
  "avc1.42001e", // Baseline L3.0
  "avc1.4d001f", // Main L3.1
] as const;

type AvcVideoEncoderConfig = VideoEncoderConfig & {
  avc?: { format: "annexb" | "avc" };
};

interface TrackProcessorLike<T> {
  readonly readable: ReadableStream<T>;
}

type TrackProcessorCtor = new <T extends VideoFrame | AudioData>(init: {
  track: MediaStreamTrack;
}) => TrackProcessorLike<T>;

export interface RecordedFragment {
  /** 0-based fragment index matching `ChunkProof.index`. */
  index: number;
  /** 1-based ISO-BMFF `mfhd.sequence_number`. */
  sequenceNumber: number;
  /** Fragment start timestamp in milliseconds from recording start. */
  start_ms: number;
  /** Fragment end timestamp in milliseconds from recording start. */
  end_ms: number;
  /** Exact `moof || mdat` bytes written verbatim into the final `.mp4`. */
  bytes: Uint8Array<ArrayBuffer>;
  /** Byte length of the `moof` box within `bytes`. */
  moofSize: number;
  /** Byte length of the `mdat` box within `bytes`. */
  mdatSize: number;
  /** Number of encoded video samples in this fragment. */
  videoFrames: number;
  /** Number of encoded audio samples in this fragment. */
  audioFrames: number;
  /** True when the first video sample in this fragment is an IDR keyframe. */
  startsWithKey: boolean;
}

export interface MediaCodecInfo {
  video: string | null;
  width: number;
  height: number;
  fps: number;
  audio: string;
}

export interface StartRecordingOptions {
  /**
   * Called once with the initial `ftyp + moov` bytes right before fragment #0
   * is emitted via `onFragment`.
   */
  onInit?: (bytes: Uint8Array<ArrayBuffer>) => void | Promise<void>;
  /**
   * Called sequentially for each sealed 2.0s `moof + mdat` fragment (including
   * the final partial fragment flushed during `stop()`). May return a Promise;
   * subsequent fragments and `stop()` await it in order.
   */
  onFragment?: (fragment: RecordedFragment) => void | Promise<void>;
  /** Optional error callback for asynchronous encoder/reader errors. */
  onError?: (error: Error) => void;
  /** Fragment duration in milliseconds. Defaults to `CHUNK_MS` (2000). */
  chunkMs?: number;
  /** Target video bitrate in bits/sec. Defaults to 1_800_000. */
  videoBitrate?: number;
  /** Target audio bitrate in bits/sec. Defaults to 128_000. */
  audioBitrate?: number;
  /** Fallback FPS when track settings omit `frameRate`. Defaults to 30. */
  fps?: number;
  /**
   * Optional already-playing `<video>` element attached to `stream`.
   * Lets the recorder inspect the browser's upright displayed dimensions (`videoWidth` x `videoHeight`)
   * and copy upright frames without opening a competing `<video>` element on mobile browsers.
   */
  videoElement?: HTMLVideoElement | null;
}

export interface EncodeGeometryInput {
  trackWidth?: number;
  trackHeight?: number;
  videoWidth?: number;
  videoHeight?: number;
  /** True when the user's mobile/touch screen is currently held in portrait orientation. */
  screenPortrait?: boolean;
  /** H.264 Level 3.1 frame macroblock cap (default 3600 = 1280x720 or 720x1280). */
  maxMacroblocks?: number;
}

export interface EncodeGeometry {
  readonly width: number;
  readonly height: number;
  readonly portrait: boolean;
  /** True whenever we must copy upright frames from `<video>` via canvas instead of raw track frames. */
  readonly useUprightCanvas: boolean;
}

export interface CoverCropRect {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
}

function toEven(n: number): number {
  return Math.max(2, Math.floor(n) & ~1);
}

/**
 * Pure geometry solver for WebCodecs H.264 encoding:
 * - Prefers the `<video>` element's upright displayed dimensions (`videoWidth` x `videoHeight`),
 *   since mobile cameras often report raw landscape sensor dimensions (1280x720) in `track.getSettings()`
 *   with rotation applied only at display time.
 * - Preserves exact aspect ratio while fitting within the H.264 Level 3.1 macroblock limit (<= 3600).
 * - Selects the upright canvas copy path whenever the displayed video is portrait, its dimensions
 *   differ from the raw track settings (sensor rotation metadata), or a mobile screen is portrait.
 */
export function computeEncodeGeometry(input: EncodeGeometryInput): EncodeGeometry {
  const maxMacroblocks = input.maxMacroblocks ?? 3600;
  const trackW = input.trackWidth && input.trackWidth > 0 ? input.trackWidth : 0;
  const trackH = input.trackHeight && input.trackHeight > 0 ? input.trackHeight : 0;
  const videoW = input.videoWidth && input.videoWidth > 0 ? input.videoWidth : 0;
  const videoH = input.videoHeight && input.videoHeight > 0 ? input.videoHeight : 0;

  let srcW = videoW || trackW || 640;
  let srcH = videoH || trackH || 480;

  // If a mobile screen is held vertically yet the camera only delivered landscape pixels in <video>,
  // encode a 3:4 upright portrait frame using center-crop so playback is upright and never stretched.
  const screenPortrait = input.screenPortrait === true;
  if (screenPortrait && srcW > srcH) {
    srcW = Math.round((srcH * 3) / 4);
  }

  let encW = toEven(srcW);
  let encH = toEven(srcH);
  const macroblocks = Math.ceil(encW / 16) * Math.ceil(encH / 16);
  if (macroblocks > maxMacroblocks) {
    // Shrink uniformly to stay safely inside H.264 L3.1 while preserving aspect ratio.
    const scale = Math.sqrt(maxMacroblocks / macroblocks) * 0.98;
    encW = toEven(encW * scale);
    encH = toEven(encH * scale);
    while (Math.ceil(encW / 16) * Math.ceil(encH / 16) > maxMacroblocks && encW > 16 && encH > 16) {
      encW = toEven(encW * 0.96);
      encH = toEven(encH * 0.96);
    }
  }

  const portrait = encH > encW;
  const trackDimsDiffer =
    videoW > 0 && videoH > 0 && trackW > 0 && trackH > 0 && (trackW !== videoW || trackH !== videoH);
  const useUprightCanvas = portrait || trackDimsDiffer || screenPortrait;

  return { width: encW, height: encH, portrait, useUprightCanvas };
}

/**
 * Computes an aspect-preserving center-crop rectangle in source `(srcW, srcH)` coordinates
 * matching destination `(dstW, dstH)` so `ctx.drawImage` never stretches or squishes frames.
 */
export function computeCoverCrop(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): CoverCropRect {
  if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) {
    return { sx: 0, sy: 0, sw: Math.max(1, srcW), sh: Math.max(1, srcH) };
  }
  const srcAspect = srcW / srcH;
  const dstAspect = dstW / dstH;
  if (srcAspect > dstAspect + 1e-3) {
    const sw = srcH * dstAspect;
    return { sx: (srcW - sw) / 2, sy: 0, sw, sh: srcH };
  }
  if (srcAspect < dstAspect - 1e-3) {
    const sh = srcW / dstAspect;
    return { sx: 0, sy: (srcH - sh) / 2, sw: srcW, sh };
  }
  return { sx: 0, sy: 0, sw: srcW, sh: srcH };
}

function isMobilePortraitScreen(): boolean {
  if (typeof window === "undefined") return false;
  const coarsePointer =
    typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  const touchCapable =
    coarsePointer || (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0);
  if (!touchCapable) return false;
  return window.innerHeight > window.innerWidth;
}

async function waitForVideoDimensions(
  video: HTMLVideoElement,
  timeoutMs = 1500,
): Promise<{ width: number; height: number }> {
  if (video.videoWidth > 0 && video.videoHeight > 0) {
    return { width: video.videoWidth, height: video.videoHeight };
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener("loadedmetadata", done);
      video.removeEventListener("resize", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    video.addEventListener("loadedmetadata", done);
    video.addEventListener("resize", done);
  });
  return { width: video.videoWidth, height: video.videoHeight };
}

export interface RecordingHandle {
  /**
   * Stops capture, flushes encoders, seals and emits the final fragment via
   * `onFragment`, and returns the complete playable `.mp4` (`ftyp + moov +
   * moof_0 + mdat_0 + ...`) with final duration metadata in `moov`.
   */
  stop(): Promise<Uint8Array<ArrayBuffer>>;
  /** Returns negotiated video/audio codec and geometry info. */
  getCodecInfo(): MediaCodecInfo;
}

interface PendingVideoSample {
  data: Uint8Array<ArrayBuffer>;
  timestampUs: number;
  isKey: boolean;
}

interface PendingAudioSample {
  data: Uint8Array<ArrayBuffer>;
  timestampUs: number;
  durationUs: number;
}

interface AudioWaiter {
  targetUs: number;
  resolve: () => void;
}

interface PickedAudioConfig {
  muxCodec: AudioMuxCodec;
  encoderConfig: AudioEncoderConfig & {
    sampleRate: number;
    numberOfChannels: number;
    bitrate: number;
  };
}

function getTrackProcessorCtor(): TrackProcessorCtor | null {
  const ctor = (globalThis as { MediaStreamTrackProcessor?: unknown }).MediaStreamTrackProcessor;
  return typeof ctor === "function" ? (ctor as TrackProcessorCtor) : null;
}

function toUint8Array(buf: AllowSharedBufferSource | undefined | null): Uint8Array<ArrayBuffer> | null {
  if (!buf) return null;
  if (buf instanceof Uint8Array) {
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    return copy;
  }
  if (ArrayBuffer.isView(buf)) {
    const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy;
  }
  if (buf instanceof ArrayBuffer) {
    return new Uint8Array(buf.slice(0));
  }
  return null;
}

function usToVideoTicks(us: number): number {
  return Math.round((us * VIDEO_TIMESCALE) / 1_000_000);
}

async function pickVideoConfig(params: {
  width: number;
  height: number;
  fps: number;
  bitrate: number;
}): Promise<AvcVideoEncoderConfig & { width: number; height: number; codec: string }> {
  // Try requested dimensions first, then scale down uniformly if a mobile HW encoder rejects high MB counts.
  const scales = [1, 0.75, 0.5] as const;
  for (const scale of scales) {
    const evenW = toEven(params.width * scale);
    const evenH = toEven(params.height * scale);
    for (const codec of VIDEO_CODEC_CANDIDATES) {
      const cfg: AvcVideoEncoderConfig & { width: number; height: number; codec: string } = {
        codec,
        width: evenW,
        height: evenH,
        bitrate: params.bitrate,
        framerate: params.fps,
        latencyMode: "realtime",
        avc: { format: "avc" },
      };
      try {
        const res = await VideoEncoder.isConfigSupported(cfg);
        if (res.supported) return cfg;
      } catch {
        // try next candidate
      }
    }
  }
  throw new Error("No supported H.264 AVCC VideoEncoder configuration found in this browser.");
}

async function pickAudioConfig(params: {
  sampleRate: number;
  channelCount: number;
  bitrate: number;
}): Promise<PickedAudioConfig | null> {
  const aacCfg = {
    codec: "mp4a.40.2",
    sampleRate: params.sampleRate,
    numberOfChannels: params.channelCount,
    bitrate: params.bitrate,
  };
  try {
    const res = await AudioEncoder.isConfigSupported(aacCfg);
    if (res.supported) return { muxCodec: "aac", encoderConfig: aacCfg };
  } catch {
    // fallback below
  }

  const opusCfg = {
    codec: "opus",
    sampleRate: 48000,
    numberOfChannels: params.channelCount,
    bitrate: 96000,
  };
  try {
    const res = await AudioEncoder.isConfigSupported(opusCfg);
    if (res.supported) return { muxCodec: "opus", encoderConfig: opusCfg };
  } catch {
    // no audio encoder
  }

  return null;
}

export class Fmp4Recorder {
  private readonly chunkMs: number;
  private readonly chunkUs: number;
  private readonly videoBitrate: number;
  private readonly audioBitrate: number;
  private fps: number;
  private readonly onInit: (bytes: Uint8Array<ArrayBuffer>) => void | Promise<void>;
  private readonly onFragment: (fragment: RecordedFragment) => void | Promise<void>;
  private readonly onError: (error: Error) => void;
  private readonly videoElement: HTMLVideoElement | null;

  private running = false;
  private stopping = false;
  private stopPromise: Promise<Uint8Array<ArrayBuffer>> | null = null;
  private videoEncoder: VideoEncoder | null = null;
  private audioEncoder: AudioEncoder | null = null;
  private audioEncoderInitPromise: Promise<boolean> | null = null;
  private videoReader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private audioReader: ReadableStreamDefaultReader<AudioData> | null = null;
  private pumpPromises: Promise<void>[] = [];
  private stopElementPump: (() => void) | null = null;

  private width = 640;
  private height = 360;
  private videoCodecString: string | null = null;
  private audioMeta: NormalizedAudioTrackConfig | null = null;
  private avcC: Uint8Array<ArrayBuffer> | null = null;
  private muxer: Fmp4Muxer | null = null;
  private initEmitted = false;

  private videoFirstWallMs: number | null = null;
  private videoFirstTsUs: number | null = null;
  private lastVideoInTsUs = -1;
  private lastForcedBucket = -1;

  private audioFirstTsUs: number | null = null;
  private audioStartOffsetUs = 0;
  private hasAudioTrack = false;
  private latestAudioOutTsUs = -1;

  private currentFragIndex = 0;
  private pendingVideo: PendingVideoSample[] = [];
  private pendingAudio: PendingAudioSample[] = [];
  private videoTickCursor = 0;
  private audioTickCursor = 0;
  private fragments: RecordedFragment[] = [];
  private sealQueue: Promise<void> = Promise.resolve();
  private audioWaiters: AudioWaiter[] = [];

  constructor(options: StartRecordingOptions = {}) {
    this.chunkMs = options.chunkMs ?? CHUNK_MS;
    this.chunkUs = this.chunkMs * 1000;
    this.videoBitrate = options.videoBitrate ?? 1_800_000;
    this.audioBitrate = options.audioBitrate ?? 128_000;
    this.fps = options.fps ?? 30;
    this.onInit = options.onInit ?? (() => {});
    this.onFragment = options.onFragment ?? (() => {});
    this.onError = options.onError ?? (() => {});
    this.videoElement = options.videoElement ?? null;
  }

  getCodecInfo(): MediaCodecInfo {
    return {
      video: this.videoCodecString,
      width: this.width,
      height: this.height,
      fps: this.fps,
      audio: this.muxer?.audio
        ? `${this.muxer.audio.codec} ${this.muxer.audio.sampleRate}Hz ${this.muxer.audio.channelCount}ch`
        : this.audioMeta
          ? `${this.audioMeta.codec} ${this.audioMeta.sampleRate}Hz ${this.audioMeta.channelCount}ch`
          : "none",
    };
  }

  async startMediaStream(stream: MediaStream): Promise<void> {
    if (typeof VideoEncoder === "undefined") {
      throw new Error("WebCodecs VideoEncoder is not available in this browser.");
    }
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) {
      throw new Error("MediaStream has no video track.");
    }
    const audioTrack = stream.getAudioTracks()[0] ?? null;
    this.hasAudioTrack = Boolean(audioTrack && typeof AudioEncoder !== "undefined");

    const settings = videoTrack.getSettings();
    const fps = Math.round(settings.frameRate || this.fps || 30);

    // Inspect the actual upright display dimensions from `<video>`: real phones often report
    // landscape sensor size (1280x720) in track settings while displaying upright portrait in <video>.
    let probeVideo: HTMLVideoElement | null = this.videoElement;
    let ownsProbeVideo = false;
    let videoDims = { width: 0, height: 0 };
    if (probeVideo) {
      videoDims = await waitForVideoDimensions(probeVideo);
    } else if (typeof document !== "undefined") {
      const hidden = document.createElement("video");
      hidden.srcObject = stream;
      hidden.muted = true;
      hidden.playsInline = true;
      await hidden.play().catch(() => {});
      videoDims = await waitForVideoDimensions(hidden);
      probeVideo = hidden;
      ownsProbeVideo = true;
    }

    const geometry = computeEncodeGeometry({
      trackWidth: settings.width,
      trackHeight: settings.height,
      videoWidth: videoDims.width,
      videoHeight: videoDims.height,
      screenPortrait: isMobilePortraitScreen(),
    });

    await this.initVideoEncoder(geometry.width, geometry.height, fps);
    this.running = true;

    const TrackProcessor = getTrackProcessorCtor();
    if (TrackProcessor && geometry.useUprightCanvas) {
      this.pumpPromises.push(this.pumpVideoViaElement(stream, true, probeVideo, ownsProbeVideo));
      if (audioTrack && this.hasAudioTrack) {
        const audioProc = new TrackProcessor<AudioData>({ track: audioTrack });
        this.audioReader = audioProc.readable.getReader();
        this.pumpPromises.push(this.pumpAudioReader(this.audioReader));
      }
    } else if (TrackProcessor) {
      if (ownsProbeVideo && probeVideo) {
        probeVideo.pause();
        probeVideo.srcObject = null;
      }
      const videoProc = new TrackProcessor<VideoFrame>({ track: videoTrack });
      this.videoReader = videoProc.readable.getReader();
      this.pumpPromises.push(this.pumpVideoReader(this.videoReader));

      if (audioTrack && this.hasAudioTrack) {
        const audioProc = new TrackProcessor<AudioData>({ track: audioTrack });
        this.audioReader = audioProc.readable.getReader();
        this.pumpPromises.push(this.pumpAudioReader(this.audioReader));
      }
    } else {
      // Fallback for Chromium builds without MediaStreamTrackProcessor: <video> + rVFC
      this.hasAudioTrack = false;
      this.pumpPromises.push(this.pumpVideoViaElement(stream, geometry.useUprightCanvas, probeVideo, ownsProbeVideo));
    }
  }

  stop(): Promise<Uint8Array<ArrayBuffer>> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<Uint8Array<ArrayBuffer>> {
    this.running = false;
    this.stopping = true;

    try {
      await this.videoReader?.cancel();
    } catch {
      // ignore cancel errors on already-ended tracks
    }
    try {
      await this.audioReader?.cancel();
    } catch {
      // ignore cancel errors on already-ended tracks
    }
    this.stopElementPump?.();
    await Promise.allSettled(this.pumpPromises);

    while (this.audioWaiters.length > 0) {
      this.audioWaiters.pop()?.resolve();
    }

    try {
      if (this.videoEncoder && this.videoEncoder.state === "configured") {
        await this.videoEncoder.flush();
      }
      if (this.audioEncoder && this.audioEncoder.state === "configured") {
        await this.audioEncoder.flush();
      }

      // Wait for prior fragments, then seal the final partial fragment.
      await this.sealQueue;
      if (this.pendingVideo.length > 0) {
        const fragIndex = this.currentFragIndex;
        const fragVideo = this.pendingVideo;
        this.pendingVideo = [];
        this.currentFragIndex += 1;
        await this.sealFragment({
          fragIndex,
          fragVideo,
          splitTsUs: null,
          isFinal: true,
        });
      }
    } finally {
      if (this.videoEncoder && this.videoEncoder.state !== "closed") {
        this.videoEncoder.close();
      }
      if (this.audioEncoder && this.audioEncoder.state !== "closed") {
        this.audioEncoder.close();
      }
    }

    if (!this.muxer || this.fragments.length === 0) {
      throw new Error("No video fragments were captured.");
    }

    const totalDurationMs = Math.round((this.videoTickCursor / VIDEO_TIMESCALE) * 1000);
    const initSegment = this.muxer.buildInitSegment(totalDurationMs);

    let totalBytes = initSegment.byteLength;
    for (const f of this.fragments) totalBytes += f.bytes.byteLength;
    const mp4Bytes = new Uint8Array(totalBytes);
    mp4Bytes.set(initSegment, 0);
    let offset = initSegment.byteLength;
    for (const f of this.fragments) {
      mp4Bytes.set(f.bytes, offset);
      offset += f.bytes.byteLength;
    }

    return mp4Bytes;
  }

  private async initVideoEncoder(width: number, height: number, fps: number): Promise<void> {
    const cfg = await pickVideoConfig({
      width,
      height,
      fps,
      bitrate: this.videoBitrate,
    });
    this.width = cfg.width;
    this.height = cfg.height;
    this.fps = fps;
    this.videoCodecString = cfg.codec;

    this.videoEncoder = new VideoEncoder({
      output: (chunk, metadata) => this.onEncodedVideoChunk(chunk, metadata),
      error: (err) => this.onError(err instanceof Error ? err : new Error(String(err))),
    });
    this.videoEncoder.configure(cfg);
  }

  private ensureAudioEncoder(sampleRate: number, channelCount: number): Promise<boolean> {
    if (this.audioEncoder) return Promise.resolve(true);
    if (this.audioEncoderInitPromise) return this.audioEncoderInitPromise;

    this.audioEncoderInitPromise = (async () => {
      const picked = await pickAudioConfig({
        sampleRate,
        channelCount,
        bitrate: this.audioBitrate,
      });
      if (!picked) {
        this.hasAudioTrack = false;
        return false;
      }
      this.audioMeta = {
        codec: picked.muxCodec,
        sampleRate: picked.encoderConfig.sampleRate,
        channelCount: picked.encoderConfig.numberOfChannels,
        bitrate: picked.encoderConfig.bitrate,
        description: null,
      };
      this.audioEncoder = new AudioEncoder({
        output: (chunk, metadata) => this.onEncodedAudioChunk(chunk, metadata),
        error: (err) => this.onError(err instanceof Error ? err : new Error(String(err))),
      });
      this.audioEncoder.configure(picked.encoderConfig);
      return true;
    })();

    return this.audioEncoderInitPromise;
  }

  private async pumpVideoReader(reader: ReadableStreamDefaultReader<VideoFrame>): Promise<void> {
    try {
      while (this.running) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        if (!this.running) {
          frame.close();
          break;
        }
        this.handleIncomingVideoFrame(frame);
      }
    } catch (err) {
      if (this.running) {
        this.onError(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async pumpAudioReader(reader: ReadableStreamDefaultReader<AudioData>): Promise<void> {
    try {
      while (this.running) {
        const { value: data, done } = await reader.read();
        if (done || !data) break;
        if (!this.running) {
          data.close();
          break;
        }
        await this.handleIncomingAudioData(data);
      }
    } catch (err) {
      if (this.running) {
        this.onError(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async pumpVideoViaElement(
    stream: MediaStream,
    upright = false,
    existingVideo: HTMLVideoElement | null = null,
    ownsExisting = false,
  ): Promise<void> {
    let video = existingVideo;
    let ownsVideo = ownsExisting;
    if (!video) {
      video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await video.play();
      ownsVideo = true;
    } else if (video.paused) {
      await video.play().catch(() => {});
    }

    const startMs = performance.now();
    // upright: draw the displayed upright <video> via aspect-preserving cover crop so the MP4 is never rotated or stretched.
    const canvas =
      upright && typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(this.width, this.height)
        : upright && typeof document !== "undefined"
          ? Object.assign(document.createElement("canvas"), { width: this.width, height: this.height })
          : null;
    const ctx = canvas?.getContext("2d") as
      | OffscreenCanvasRenderingContext2D
      | CanvasRenderingContext2D
      | null;

    return new Promise((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (ownsVideo && video) {
          video.pause();
          video.srcObject = null;
        }
        resolve();
      };
      this.stopElementPump = finish; // stop() must not wait for a frame callback that may never come
      const onFrame = (): void => {
        if (!this.running || !video) {
          finish();
          return;
        }
        const tsUs = Math.round((performance.now() - startMs) * 1000);
        if (canvas && ctx) {
          const vw = video.videoWidth || canvas.width;
          const vh = video.videoHeight || canvas.height;
          const crop = computeCoverCrop(vw, vh, canvas.width, canvas.height);
          ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, canvas.width, canvas.height);
        }
        const frame = new VideoFrame(canvas ?? video, { timestamp: tsUs });
        this.handleIncomingVideoFrame(frame);
        video.requestVideoFrameCallback(onFrame);
      };
      video.requestVideoFrameCallback(onFrame);
    });
  }

  private handleIncomingVideoFrame(frame: VideoFrame): void {
    try {
      if (!this.running || !this.videoEncoder || this.videoEncoder.state !== "configured") {
        return;
      }

      if (this.videoFirstTsUs === null) {
        this.videoFirstTsUs = frame.timestamp;
        this.videoFirstWallMs = performance.now();
      }

      let relTsUs = Math.max(0, Math.round(frame.timestamp - this.videoFirstTsUs));
      if (relTsUs <= this.lastVideoInTsUs) {
        relTsUs = this.lastVideoInTsUs + 1000;
      }
      this.lastVideoInTsUs = relTsUs;

      const bucket = Math.floor(relTsUs / this.chunkUs);
      const isKey = bucket > this.lastForcedBucket;

      // Avoid backpressure OOM, but never drop a forced keyframe
      if (!isKey && this.videoEncoder.encodeQueueSize > 6) {
        return;
      }
      if (isKey) {
        this.lastForcedBucket = bucket;
      }

      const cloned = new VideoFrame(frame, { timestamp: relTsUs });
      try {
        this.videoEncoder.encode(cloned, { keyFrame: isKey });
      } finally {
        cloned.close();
      }
    } finally {
      frame.close();
    }
  }

  private async handleIncomingAudioData(data: AudioData): Promise<void> {
    try {
      if (!this.running || !this.hasAudioTrack) return;
      if (this.videoFirstWallMs === null || this.videoFirstTsUs === null) return;
      if (data.format === null) return;

      const ok = await this.ensureAudioEncoder(data.sampleRate, data.numberOfChannels);
      if (!ok || !this.running || !this.audioEncoder || this.audioEncoder.state !== "configured") {
        return;
      }

      if (this.audioFirstTsUs === null) {
        this.audioFirstTsUs = data.timestamp;
        const rawDelta = data.timestamp - this.videoFirstTsUs;
        if (Math.abs(rawDelta) < 1_000_000) {
          this.audioStartOffsetUs = Math.max(0, Math.round(rawDelta));
        } else {
          this.audioStartOffsetUs = Math.max(
            0,
            Math.round((performance.now() - this.videoFirstWallMs) * 1000),
          );
        }
      }

      const relTsUs = this.audioStartOffsetUs + Math.round(data.timestamp - this.audioFirstTsUs);
      const numFrames = data.numberOfFrames;
      const numChannels = data.numberOfChannels;
      const format = data.format;
      const isPlanar = format.endsWith("-planar");
      const bytesPerSample =
        format.startsWith("f32") || format.startsWith("s32")
          ? 4
          : format.startsWith("s16")
            ? 2
            : 1;
      const planeCount = isPlanar ? numChannels : 1;
      const planeBytes = (isPlanar ? numFrames : numFrames * numChannels) * bytesPerSample;
      const buf = new Uint8Array(planeBytes * planeCount);
      for (let p = 0; p < planeCount; p++) {
        data.copyTo(buf.subarray(p * planeBytes, (p + 1) * planeBytes), { planeIndex: p });
      }
      const normData = new AudioData({
        format,
        sampleRate: data.sampleRate,
        numberOfFrames: numFrames,
        numberOfChannels: numChannels,
        timestamp: Math.max(0, relTsUs),
        data: buf,
      });
      try {
        this.audioEncoder.encode(normData);
      } finally {
        normData.close();
      }
    } finally {
      data.close();
    }
  }

  private onEncodedVideoChunk(
    chunk: EncodedVideoChunk,
    metadata?: EncodedVideoChunkMetadata,
  ): void {
    if (metadata?.decoderConfig?.description && !this.avcC) {
      this.avcC = toUint8Array(metadata.decoderConfig.description);
    }

    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    const sample: PendingVideoSample = {
      data: bytes,
      timestampUs: chunk.timestamp,
      isKey: chunk.type === "key",
    };

    // Seal the previous 2.0s fragment when the next forced keyframe arrives
    const boundaryUs = (this.currentFragIndex + 1) * this.chunkUs;
    if (sample.isKey && this.pendingVideo.length > 0 && sample.timestampUs >= boundaryUs) {
      const fragIndex = this.currentFragIndex;
      const fragVideo = this.pendingVideo;
      this.pendingVideo = [sample];
      this.currentFragIndex += 1;
      const splitTsUs = sample.timestampUs;

      this.sealQueue = this.sealQueue.then(() =>
        this.sealFragment({ fragIndex, fragVideo, splitTsUs, isFinal: false }),
      );
      return;
    }

    this.pendingVideo.push(sample);
  }

  private onEncodedAudioChunk(
    chunk: EncodedAudioChunk,
    metadata?: EncodedAudioChunkMetadata,
  ): void {
    if (metadata?.decoderConfig?.description && this.audioMeta && !this.audioMeta.description) {
      this.audioMeta.description = toUint8Array(metadata.decoderConfig.description);
    }

    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    this.pendingAudio.push({
      data: bytes,
      timestampUs: chunk.timestamp,
      durationUs:
        chunk.duration ??
        Math.round((1024 * 1_000_000) / (this.audioMeta?.sampleRate ?? 48000)),
    });
    this.latestAudioOutTsUs = chunk.timestamp;

    for (let i = this.audioWaiters.length - 1; i >= 0; i--) {
      const w = this.audioWaiters[i];
      if (this.latestAudioOutTsUs >= w.targetUs) {
        this.audioWaiters.splice(i, 1);
        w.resolve();
      }
    }
  }

  private waitForAudioUpTo(targetUs: number, timeoutMs = 120): Promise<void> {
    if (
      !this.hasAudioTrack ||
      !this.audioMeta ||
      this.latestAudioOutTsUs >= targetUs ||
      this.stopping
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.audioWaiters.indexOf(waiter);
        if (idx !== -1) this.audioWaiters.splice(idx, 1);
        resolve();
      }, timeoutMs);
      const waiter: AudioWaiter = {
        targetUs,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      this.audioWaiters.push(waiter);
    });
  }

  private ensureMuxer(): Fmp4Muxer {
    if (this.muxer) return this.muxer;
    if (!this.avcC) {
      throw new Error("Missing avcC decoderConfig.description from VideoEncoder.");
    }
    this.muxer = new Fmp4Muxer({
      width: this.width,
      height: this.height,
      fps: this.fps,
      videoTimescale: VIDEO_TIMESCALE,
      avcC: this.avcC,
      audio: this.hasAudioTrack && this.audioMeta ? this.audioMeta : null,
    });
    return this.muxer;
  }

  private async sealFragment(params: {
    fragIndex: number;
    fragVideo: PendingVideoSample[];
    splitTsUs: number | null;
    isFinal: boolean;
  }): Promise<void> {
    const { fragIndex, fragVideo, splitTsUs, isFinal } = params;
    if (fragVideo.length === 0) return;
    if (!isFinal && splitTsUs !== null) {
      await this.waitForAudioUpTo(splitTsUs, 120);
    }

    const muxer = this.ensureMuxer();
    if (!this.initEmitted) {
      this.initEmitted = true;
      await this.onInit(muxer.buildInitSegment(0));
    }

    // Slice audio chunks belonging to this fragment
    let fragAudio: PendingAudioSample[] = [];
    if (muxer.audio) {
      if (isFinal || splitTsUs === null) {
        fragAudio = this.pendingAudio;
        this.pendingAudio = [];
      } else {
        const keep: PendingAudioSample[] = [];
        for (const a of this.pendingAudio) {
          if (a.timestampUs < splitTsUs) fragAudio.push(a);
          else keep.push(a);
        }
        this.pendingAudio = keep;
      }
    }

    // Exact video sample durations in 90kHz ticks without cumulative drift
    const videoBaseDecodeTime = this.videoTickCursor;
    const videoSamples: Array<{
      data: Uint8Array<ArrayBuffer>;
      duration: number;
      isKey: boolean;
    }> = [];
    let sumVideoTicks = 0;

    for (let i = 0; i < fragVideo.length; i++) {
      let durTicks: number;
      if (i < fragVideo.length - 1) {
        durTicks = Math.max(
          1,
          usToVideoTicks(fragVideo[i + 1].timestampUs) - usToVideoTicks(fragVideo[i].timestampUs),
        );
      } else if (!isFinal && splitTsUs !== null) {
        const targetEndTick = usToVideoTicks(splitTsUs);
        durTicks = Math.max(1, targetEndTick - (videoBaseDecodeTime + sumVideoTicks));
      } else {
        durTicks =
          fragVideo.length > 1
            ? Math.max(1, Math.round(sumVideoTicks / (fragVideo.length - 1)))
            : Math.round(VIDEO_TIMESCALE / this.fps);
      }
      sumVideoTicks += durTicks;
      videoSamples.push({
        data: fragVideo[i].data,
        duration: durTicks,
        isKey: fragVideo[i].isKey,
      });
    }
    this.videoTickCursor += sumVideoTicks;

    // Audio sample durations in audio sampleRate ticks
    const audioBaseDecodeTime = this.audioTickCursor;
    const audioSamples: Array<{ data: Uint8Array<ArrayBuffer>; duration: number }> = [];
    if (muxer.audio && fragAudio.length > 0) {
      const defaultTicks = muxer.audio.codec === "opus" ? 960 : 1024;
      let sumAudioTicks = 0;
      for (const a of fragAudio) {
        const durTicks =
          muxer.audio.codec === "aac"
            ? 1024
            : Math.max(
                1,
                Math.round((a.durationUs * muxer.audio.sampleRate) / 1_000_000) || defaultTicks,
              );
        sumAudioTicks += durTicks;
        audioSamples.push({ data: a.data, duration: durTicks });
      }
      this.audioTickCursor += sumAudioTicks;
    }

    const { sequenceNumber, bytes, moofSize, mdatSize } = muxer.createFragment({
      videoSamples,
      audioSamples,
      videoBaseDecodeTime,
      audioBaseDecodeTime,
    });

    const start_ms = Math.round((videoBaseDecodeTime / VIDEO_TIMESCALE) * 1000);
    const end_ms = Math.round((this.videoTickCursor / VIDEO_TIMESCALE) * 1000);

    const fragment: RecordedFragment = {
      index: fragIndex,
      sequenceNumber,
      start_ms,
      end_ms,
      bytes,
      moofSize,
      mdatSize,
      videoFrames: videoSamples.length,
      audioFrames: audioSamples.length,
      startsWithKey: Boolean(videoSamples[0]?.isKey),
    };

    this.fragments.push(fragment);
    await this.onFragment(fragment);
  }
}

/**
 * Start recording a live `MediaStream` into 2.0s fMP4 (`moof + mdat`) chunks.
 *
 * Returns a handle whose `stop()` method flushes WebCodecs encoders, emits the
 * final fragment via `onFragment`, and resolves to the full playable `.mp4`
 * `Uint8Array` (`ftyp + moov + moof_0 + mdat_0 + ...`).
 */
export async function startRecording(
  stream: MediaStream,
  options: StartRecordingOptions = {},
): Promise<RecordingHandle> {
  const recorder = new Fmp4Recorder(options);
  await recorder.startMediaStream(stream);
  return {
    stop: () => recorder.stop(),
    getCodecInfo: () => recorder.getCodecInfo(),
  };
}
