import {
  acousticCodeFromSeed,
  analyzeAcousticRecording,
  detectTestTone,
  synthesizeTestTone,
  synthesizeAcousticChime,
  type AcousticTelemetry,
} from "@hp/liveness";

export interface AcquiredCaptchaMedia {
  readonly stream: MediaStream;
  readonly hasAudio: boolean;
}

export interface MediaDevicesLike {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
}

// 720p: the preview is now full-screen, and 640x480 looked soft on laptops; the tracker downsamples for scoring anyway.
const CAPTCHA_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 30 },
  facingMode: "user",
};

/** Raw mic constraints with all DSP processing disabled so room echo & delay stay intact. */
export const CAPTCHA_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 1,
};

/**
 * Requests camera + microphone in ONE browser permission prompt.
 * If the microphone is denied or unavailable, falls back seamlessly to camera-only so
 * the acoustic check is skipped and the CAPTCHA still works.
 */
export async function acquireCaptchaMedia(
  mediaDevices: MediaDevicesLike,
): Promise<AcquiredCaptchaMedia> {
  try {
    const stream = await mediaDevices.getUserMedia({
      video: CAPTCHA_VIDEO_CONSTRAINTS,
      audio: CAPTCHA_AUDIO_CONSTRAINTS,
    });
    return { stream, hasAudio: stream.getAudioTracks().length > 0 };
  } catch {
    const stream = await mediaDevices.getUserMedia({
      video: CAPTCHA_VIDEO_CONSTRAINTS,
      audio: false,
    });
    return { stream, hasAudio: false };
  }
}

export interface AcousticChimeHandle {
  /** Stops playback/capture, analyzes locally, discards raw PCM, and returns compact telemetry. */
  finish(): Promise<AcousticTelemetry | null>;
  /** Cancels playback/capture immediately and releases Web Audio resources. */
  abort(): void;
}

/**
 * Plays the seed-derived 2–4 kHz chime through Web Audio while recording the mic track from
 * `stream` into an in-RAM Float32Array buffer (never uploaded).
 * Returns `null` if audio is unavailable or Web Audio cannot start so CAPTCHA flow never fails.
 */
export function startAcousticChime(
  stream: MediaStream,
  challengeSeed: string,
): AcousticChimeHandle | null {
  if (stream.getAudioTracks().length === 0) return null;
  const AudioCtx =
    typeof window !== "undefined"
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;
  if (!AudioCtx) return null;

  let ctx: AudioContext | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let silentGain: GainNode | null = null;
  let chimeNode: AudioBufferSourceNode | null = null;
  let stopped = false;

  const code = acousticCodeFromSeed(challengeSeed);
  const chunks: Float32Array[] = [];
  let totalSamples = 0;
  let callbackCount = 0;
  let playStartSampleIndex: number | null = null;
  let playbackScheduled = false;
  let sampleRate = 48_000;

  try {
    ctx = new AudioCtx();
    sampleRate = ctx.sampleRate || 48_000;

    // Only pull the audio tracks into Web Audio so video tracks stay untouched
    const audioOnlyStream = new MediaStream(stream.getAudioTracks());
    sourceNode = ctx.createMediaStreamSource(audioOnlyStream);

    // ScriptProcessorNode (2048 frames ≈ 42ms) requires no external AudioWorklet module (offline-safe D-014)
    processor = ctx.createScriptProcessor(2048, 1, 1);
    silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    // Synthesize exact sample-accurate chime buffer (pleasant volume, smooth Hann ramps)
    const chimePcm = synthesizeAcousticChime(code, sampleRate, {
      durationMs: code.total_end_ms + 120,
      gain: 0.32,
    });
    const audioBuffer = ctx.createBuffer(1, chimePcm.length, sampleRate);
    audioBuffer.copyToChannel(chimePcm as Float32Array<ArrayBuffer>, 0);

    chimeNode = ctx.createBufferSource();
    chimeNode.buffer = audioBuffer;
    chimeNode.connect(ctx.destination);

    const activeCtx = ctx;
    const activeChime = chimeNode;
    processor.onaudioprocess = (event) => {
      if (stopped) return;
      const input = event.inputBuffer.getChannelData(0);
      const copy = new Float32Array(input.length);
      copy.set(input);
      chunks.push(copy);
      totalSamples += copy.length;
      callbackCount += 1;

      // Schedule chime playback once capture has reached steady state (3rd callback ≈ 128ms)
      // so Windows/macOS mic startup latency never introduces negative sample-offset drift.
      if (!playbackScheduled && callbackCount >= 3) {
        playbackScheduled = true;
        const leadSec = 0.12;
        playStartSampleIndex = totalSamples + Math.round(leadSec * sampleRate);
        try {
          activeChime.start(activeCtx.currentTime + leadSec);
        } catch {
          playbackScheduled = false;
          playStartSampleIndex = null;
        }
      }
    };

    sourceNode.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(ctx.destination);

    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
  } catch {
    try {
      void ctx?.close();
    } catch {}
    return null;
  }

  const teardown = () => {
    if (stopped) return;
    stopped = true;
    try {
      chimeNode?.stop();
    } catch {}
    try {
      chimeNode?.disconnect();
    } catch {}
    try {
      if (processor) processor.onaudioprocess = null;
      processor?.disconnect();
    } catch {}
    try {
      sourceNode?.disconnect();
    } catch {}
    try {
      silentGain?.disconnect();
    } catch {}
    const closing = ctx;
    ctx = null;
    sourceNode = null;
    processor = null;
    silentGain = null;
    chimeNode = null;
    if (closing) {
      void closing.close().catch(() => {});
    }
  };

  const clearBuffers = () => {
    for (const c of chunks) c.fill(0);
    chunks.length = 0;
    totalSamples = 0;
  };

  return {
    async finish(): Promise<AcousticTelemetry | null> {
      teardown();
      if (
        !playbackScheduled ||
        playStartSampleIndex === null ||
        totalSamples < Math.round(sampleRate * 0.5)
      ) {
        clearBuffers();
        return null;
      }

      try {
        // Concatenate raw mono PCM
        const raw = new Float32Array(totalSamples);
        let offset = 0;
        for (const c of chunks) {
          raw.set(c, offset);
          offset += c.length;
        }
        clearBuffers();

        // Align sample 0 to `playStartSampleIndex` so measured delay is true speaker->room->mic latency
        const aligned =
          playStartSampleIndex >= 0 && playStartSampleIndex < raw.length
            ? raw.subarray(playStartSampleIndex)
            : raw;

        const telemetry = analyzeAcousticRecording(code, aligned, sampleRate);
        raw.fill(0);
        return telemetry;
      } catch {
        clearBuffers();
        return null;
      }
    },

    abort(): void {
      teardown();
      clearBuffers();
    },
  };
}

export interface TestToneLoop {
  stop(): void;
}

/**
 * sound step: plays the short test tone every `attemptMs` and listens on the mic track.
 * Calls `onResult(true)` as soon as one tone is heard, `onResult(false)` for each one that was not.
 * Raw mic audio stays in RAM and is zeroed after each analysis; nothing is uploaded.
 * Returns null when there is no mic track or no Web Audio (the caller skips the step).
 */
export function startTestToneLoop(
  stream: MediaStream,
  opts: { attemptMs: number; onResult: (heard: boolean) => void },
): TestToneLoop | null {
  if (stream.getAudioTracks().length === 0) return null;
  const AudioCtx =
    typeof window !== "undefined"
      ? window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;
  if (!AudioCtx) return null;

  let ctx: AudioContext;
  let source: MediaStreamAudioSourceNode;
  let processor: ScriptProcessorNode;
  let sink: GainNode;
  try {
    ctx = new AudioCtx();
    source = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    processor = ctx.createScriptProcessor(2048, 1, 1);
    sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(processor);
    processor.connect(sink);
    sink.connect(ctx.destination);
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  } catch {
    return null;
  }

  const sampleRate = ctx.sampleRate || 48_000;
  const tone = synthesizeTestTone(sampleRate);
  const maxSamples = Math.round((opts.attemptMs / 1000) * sampleRate);
  let chunks: Float32Array[] = [];
  let total = 0;
  let stopped = false;
  processor.onaudioprocess = (event) => {
    if (stopped || total >= maxSamples) return;
    const copy = new Float32Array(event.inputBuffer.getChannelData(0));
    chunks.push(copy);
    total += copy.length;
  };

  const playTone = () => {
    chunks.forEach((c) => c.fill(0));
    chunks = [];
    total = 0;
    try {
      const buffer = ctx.createBuffer(1, tone.length, sampleRate);
      buffer.copyToChannel(tone as Float32Array<ArrayBuffer>, 0);
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(ctx.destination);
      node.start(ctx.currentTime + 0.05);
    } catch {
      /* analysed as "not heard" */
    }
  };

  const analyse = () => {
    const pcm = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) {
      pcm.set(c, offset);
      offset += c.length;
      c.fill(0);
    }
    chunks = [];
    total = 0;
    const heard = detectTestTone(pcm, sampleRate).heard;
    pcm.fill(0);
    return heard;
  };

  playTone();
  const timer = setInterval(() => {
    if (stopped) return;
    const heard = analyse();
    opts.onResult(heard);
    if (!stopped && !heard) playTone();
  }, opts.attemptMs);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      processor.onaudioprocess = null;
      chunks.forEach((c) => c.fill(0));
      chunks = [];
      for (const n of [source, processor, sink]) {
        try {
          n.disconnect();
        } catch {}
      }
      void ctx.close().catch(() => {});
    },
  };
}
