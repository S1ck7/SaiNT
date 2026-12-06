import { afterEach, describe, expect, it } from "vitest";
import {
  Fmp4Muxer,
  buildAacAudioSpecificConfig,
  startRecording,
  type RecordedFragment,
} from "./index";

interface ParsedBox {
  type: string;
  offset: number;
  size: number;
  payload: Uint8Array;
}

function parseBoxes(bytes: Uint8Array, start = 0, end = bytes.byteLength): ParsedBox[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: ParsedBox[] = [];
  let offset = start;

  while (offset + 8 <= end) {
    let size = dv.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    let headerSize = 8;
    if (size === 1) {
      size = Number(dv.getBigUint64(offset + 8, false));
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize || offset + size > end) {
      throw new Error(`Corrupt box "${type}" at offset ${offset} (size=${size})`);
    }
    boxes.push({
      type,
      offset,
      size,
      payload: bytes.subarray(offset + headerSize, offset + size),
    });
    offset += size;
  }

  return boxes;
}

function extractMoofMdatSlices(bytes: Uint8Array): Uint8Array[] {
  const top = parseBoxes(bytes);
  const slices: Uint8Array[] = [];
  for (let i = 0; i < top.length - 1; i++) {
    if (top[i].type === "moof" && top[i + 1].type === "mdat") {
      slices.push(bytes.subarray(top[i].offset, top[i + 1].offset + top[i + 1].size));
      i += 1;
    }
  }
  return slices;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

// Minimal valid AVCDecoderConfigurationRecord (version=1, Baseline profile, 4-byte NAL length)
const SAMPLE_AVCC = new Uint8Array([
  0x01, 0x42, 0x00, 0x1f, 0xff, 0xe1, 0x00, 0x04,
  0x67, 0x42, 0x00, 0x1f, 0x01, 0x00, 0x02, 0x68, 0xce,
]);

describe("Fmp4Muxer", () => {
  it("builds valid 2-second moof+mdat fragments with both video and audio tracks", () => {
    const fps = 30;
    const videoTimescale = 90000;
    const videoTicksPerFrame = videoTimescale / fps; // 3000
    const framesPerChunk = fps * 2; // 60 frames = 2.0s
    const audioFramesPerChunk = 94; // ~2.005s at 48kHz (1024 samples/frame)

    const muxer = new Fmp4Muxer({
      width: 640,
      height: 360,
      fps,
      videoTimescale,
      avcC: SAMPLE_AVCC,
      audio: {
        codec: "aac",
        sampleRate: 48000,
        channelCount: 1,
        bitrate: 128000,
      },
    });

    const liveFragments = [];
    let videoBaseDecodeTime = 0;
    let audioBaseDecodeTime = 0;

    for (let chunkIdx = 0; chunkIdx < 3; chunkIdx++) {
      const videoSamples = Array.from({ length: framesPerChunk }, (_, i) => {
        const payload = new Uint8Array(i === 0 ? 120 : 40);
        payload.fill((chunkIdx * 64 + i) & 0xff);
        return {
          data: payload,
          duration: videoTicksPerFrame,
          isKey: i === 0,
        };
      });

      const audioSamples = Array.from({ length: audioFramesPerChunk }, (_, i) => {
        const payload = new Uint8Array(24);
        payload.fill((0xa0 + chunkIdx * 16 + i) & 0xff);
        return {
          data: payload,
          duration: 1024,
        };
      });

      const frag = muxer.createFragment({
        videoSamples,
        audioSamples,
        videoBaseDecodeTime,
        audioBaseDecodeTime,
      });
      liveFragments.push({ frag, videoSamples, audioSamples, videoBaseDecodeTime, audioBaseDecodeTime });

      videoBaseDecodeTime += framesPerChunk * videoTicksPerFrame;
      audioBaseDecodeTime += audioFramesPerChunk * 1024;
    }

    const initInitial = muxer.buildInitSegment(0);
    const initFinal = muxer.buildInitSegment(6000);
    expect(initFinal.byteLength).toBeGreaterThan(initInitial.byteLength); // adds mvex/mehd

    const fullMp4 = concatBytes([initFinal, ...liveFragments.map((f) => f.frag.bytes)]);

    // 1. Top-level box order: ftyp + moov + 3x (moof + mdat)
    const topBoxes = parseBoxes(fullMp4);
    expect(topBoxes.map((b) => b.type)).toEqual([
      "ftyp",
      "moov",
      "moof",
      "mdat",
      "moof",
      "mdat",
      "moof",
      "mdat",
    ]);

    // 2. moov contains mvhd (duration = 6000), two traks (video + audio), and mvex with mehd + 2x trex
    const moovChildren = parseBoxes(topBoxes[1].payload);
    expect(moovChildren.map((b) => b.type)).toEqual(["mvhd", "trak", "trak", "mvex"]);
    const mvhdDv = new DataView(
      moovChildren[0].payload.buffer,
      moovChildren[0].payload.byteOffset,
      moovChildren[0].payload.byteLength,
    );
    expect(mvhdDv.getUint32(12, false)).toBe(1000); // movie timescale = ms
    expect(mvhdDv.getUint32(16, false)).toBe(6000); // totalDurationMs
    const mvexChildren = parseBoxes(moovChildren[3].payload);
    expect(mvexChildren.map((b) => b.type)).toEqual(["mehd", "trex", "trex"]);

    // 3. Extracted moof+mdat slices match live fragment bytes bit-for-bit
    const extracted = extractMoofMdatSlices(fullMp4);
    expect(extracted).toHaveLength(3);

    for (let i = 0; i < 3; i++) {
      const { frag, videoSamples, audioSamples, videoBaseDecodeTime: vBdt, audioBaseDecodeTime: aBdt } =
        liveFragments[i];
      expect(extracted[i]).toEqual(frag.bytes);

      const fragBoxes = parseBoxes(frag.bytes);
      expect(fragBoxes.map((b) => b.type)).toEqual(["moof", "mdat"]);
      const [moofBox, mdatBox] = fragBoxes;
      expect(moofBox.size).toBe(frag.moofSize);
      expect(mdatBox.size).toBe(frag.mdatSize);

      const moofChildren = parseBoxes(moofBox.payload);
      expect(moofChildren.map((b) => b.type)).toEqual(["mfhd", "traf", "traf"]);

      // mfhd sequence_number = 1, 2, 3
      const mfhdDv = new DataView(
        moofChildren[0].payload.buffer,
        moofChildren[0].payload.byteOffset,
        moofChildren[0].payload.byteLength,
      );
      expect(mfhdDv.getUint32(4, false)).toBe(i + 1);

      // Track 1 (video) traf
      const videoTraf = parseBoxes(moofChildren[1].payload);
      expect(videoTraf.map((b) => b.type)).toEqual(["tfhd", "tfdt", "trun"]);
      const vTfdtDv = new DataView(
        videoTraf[1].payload.buffer,
        videoTraf[1].payload.byteOffset,
        videoTraf[1].payload.byteLength,
      );
      expect(Number(vTfdtDv.getBigUint64(4, false))).toBe(vBdt);

      const vTrunDv = new DataView(
        videoTraf[2].payload.buffer,
        videoTraf[2].payload.byteOffset,
        videoTraf[2].payload.byteLength,
      );
      expect(vTrunDv.getUint32(4, false)).toBe(framesPerChunk);
      expect(vTrunDv.getInt32(8, false)).toBe(moofBox.size + 8); // exact mdat payload start
      // First sample is IDR keyframe (0x02000000), second is non-sync (0x01010000)
      expect(vTrunDv.getUint32(12 + 8, false)).toBe(0x02000000);
      expect(vTrunDv.getUint32(12 + 12 + 8, false)).toBe(0x01010000);

      // Track 2 (audio) traf
      const audioTraf = parseBoxes(moofChildren[2].payload);
      expect(audioTraf.map((b) => b.type)).toEqual(["tfhd", "tfdt", "trun"]);
      const aTfdtDv = new DataView(
        audioTraf[1].payload.buffer,
        audioTraf[1].payload.byteOffset,
        audioTraf[1].payload.byteLength,
      );
      expect(Number(aTfdtDv.getBigUint64(4, false))).toBe(aBdt);

      const videoPayloadBytes = videoSamples.reduce((sum, s) => sum + s.data.byteLength, 0);
      const aTrunDv = new DataView(
        audioTraf[2].payload.buffer,
        audioTraf[2].payload.byteOffset,
        audioTraf[2].payload.byteLength,
      );
      expect(aTrunDv.getUint32(4, false)).toBe(audioFramesPerChunk);
      expect(aTrunDv.getInt32(8, false)).toBe(moofBox.size + 8 + videoPayloadBytes);

      // mdat payload equals exact video || audio bytes
      const expectedMdat = concatBytes([
        ...videoSamples.map((s) => s.data),
        ...audioSamples.map((s) => s.data),
      ]);
      expect(mdatBox.payload).toEqual(expectedMdat);
    }
  });

  it("supports video-only mode and Opus audio fallback", () => {
    const videoOnly = new Fmp4Muxer({
      width: 320,
      height: 240,
      avcC: SAMPLE_AVCC,
      audio: null,
    });
    const init = videoOnly.buildInitSegment(2000);
    const moov = parseBoxes(init)[1];
    expect(parseBoxes(moov.payload).map((b) => b.type)).toEqual(["mvhd", "trak", "mvex"]);

    const frag = videoOnly.createFragment({
      videoSamples: [{ data: new Uint8Array([1, 2, 3, 4]), duration: 3000, isKey: true }],
      videoBaseDecodeTime: 0,
    });
    const moof = parseBoxes(frag.bytes)[0];
    expect(parseBoxes(moof.payload).map((b) => b.type)).toEqual(["mfhd", "traf"]);

    const opusMuxer = new Fmp4Muxer({
      width: 320,
      height: 240,
      avcC: SAMPLE_AVCC,
      audio: { codec: "opus", sampleRate: 48000, channelCount: 2 },
    });
    const opusInit = opusMuxer.buildInitSegment(2000);
    const opusMoov = parseBoxes(opusInit)[1];
    const audioTrak = parseBoxes(opusMoov.payload)[2];
    const asciiDump = new TextDecoder("latin1").decode(audioTrak.payload);
    expect(asciiDump).toContain("Opus");
    expect(asciiDump).toContain("dOps");
  });

  it("builds valid MPEG-4 AAC-LC AudioSpecificConfig and rejects empty fragments", () => {
    expect(Array.from(buildAacAudioSpecificConfig(48000, 1))).toEqual([0x11, 0x88]);
    expect(Array.from(buildAacAudioSpecificConfig(48000, 2))).toEqual([0x11, 0x90]);
    expect(Array.from(buildAacAudioSpecificConfig(44100, 2))).toEqual([0x12, 0x10]);
    expect(() => buildAacAudioSpecificConfig(12345, 1)).toThrow(/Unsupported AAC sampleRate/);

    const muxer = new Fmp4Muxer({ width: 320, height: 240, avcC: SAMPLE_AVCC });
    expect(() =>
      muxer.createFragment({ videoSamples: [], audioSamples: [], videoBaseDecodeTime: 0 }),
    ).toThrow(/Cannot create empty fragment/);
  });
});

describe("startRecording", () => {
  const originalGlobals = new Map<string, unknown>();

  function stubGlobal(name: string, value: unknown): void {
    if (!originalGlobals.has(name)) {
      originalGlobals.set(name, (globalThis as Record<string, unknown>)[name]);
    }
    (globalThis as Record<string, unknown>)[name] = value;
  }

  afterEach(() => {
    for (const [name, value] of originalGlobals.entries()) {
      if (value === undefined) {
        delete (globalThis as Record<string, unknown>)[name];
      } else {
        (globalThis as Record<string, unknown>)[name] = value;
      }
    }
    originalGlobals.clear();
  });

  it("forces IDR keyframes every 2.0s, emits onInit + ordered fragments, and returns full fMP4 on stop", async () => {
    const encodedKeyFlags: Array<{ timestamp: number; keyFrame: boolean }> = [];

    class FakeVideoFrame {
      readonly timestamp: number;
      closed = false;
      constructor(source: { timestamp?: number }, init?: { timestamp?: number }) {
        this.timestamp = init?.timestamp ?? source.timestamp ?? 0;
      }
      close(): void {
        this.closed = true;
      }
    }

    class FakeAudioData {
      readonly format: AudioSampleFormat;
      readonly sampleRate: number;
      readonly numberOfFrames: number;
      readonly numberOfChannels: number;
      readonly timestamp: number;
      private readonly raw: Uint8Array;
      constructor(init: {
        format: AudioSampleFormat;
        sampleRate: number;
        numberOfFrames: number;
        numberOfChannels: number;
        timestamp: number;
        data: BufferSource;
      }) {
        this.format = init.format;
        this.sampleRate = init.sampleRate;
        this.numberOfFrames = init.numberOfFrames;
        this.numberOfChannels = init.numberOfChannels;
        this.timestamp = init.timestamp;
        this.raw =
          init.data instanceof ArrayBuffer
            ? new Uint8Array(init.data.slice(0))
            : new Uint8Array(init.data.buffer.slice(init.data.byteOffset, init.data.byteOffset + init.data.byteLength));
      }
      copyTo(dest: ArrayBufferView): void {
        new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength).set(this.raw);
      }
      close(): void {}
    }

    class FakeVideoEncoder {
      state: CodecState = "unconfigured";
      encodeQueueSize = 0;
      private readonly output: (chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata) => void;
      private sentMeta = false;

      static async isConfigSupported(cfg: VideoEncoderConfig): Promise<VideoEncoderSupport> {
        return { supported: cfg.codec === "avc1.42001f", config: cfg };
      }

      constructor(init: VideoEncoderInit) {
        this.output = init.output;
      }

      configure(): void {
        this.state = "configured";
      }

      encode(frame: FakeVideoFrame, opts?: VideoEncoderEncodeOptions): void {
        const keyFrame = Boolean(opts?.keyFrame);
        encodedKeyFlags.push({ timestamp: frame.timestamp, keyFrame });
        const payload = new Uint8Array(keyFrame ? 96 : 32);
        payload.fill(keyFrame ? 0x65 : 0x41);
        const chunk = {
          type: keyFrame ? "key" : "delta",
          timestamp: frame.timestamp,
          duration: 33333,
          byteLength: payload.byteLength,
          copyTo(dest: BufferSource) {
            const view =
              dest instanceof ArrayBuffer
                ? new Uint8Array(dest)
                : new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength);
            view.set(payload);
          },
        } as unknown as EncodedVideoChunk;

        const meta: EncodedVideoChunkMetadata | undefined = !this.sentMeta
          ? { decoderConfig: { codec: "avc1.42001f", description: SAMPLE_AVCC } }
          : undefined;
        this.sentMeta = true;
        this.output(chunk, meta);
      }

      async flush(): Promise<void> {}
      close(): void {
        this.state = "closed";
      }
    }

    class FakeAudioEncoder {
      state: CodecState = "unconfigured";
      private readonly output: (chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata) => void;
      private sentMeta = false;

      static async isConfigSupported(cfg: AudioEncoderConfig): Promise<AudioEncoderSupport> {
        return { supported: cfg.codec === "mp4a.40.2", config: cfg };
      }

      constructor(init: AudioEncoderInit) {
        this.output = init.output;
      }

      configure(): void {
        this.state = "configured";
      }

      encode(data: FakeAudioData): void {
        const payload = new Uint8Array(16).fill(0x22);
        const chunk = {
          type: "key",
          timestamp: data.timestamp,
          duration: Math.round((1024 * 1_000_000) / data.sampleRate),
          byteLength: payload.byteLength,
          copyTo(dest: BufferSource) {
            const view =
              dest instanceof ArrayBuffer
                ? new Uint8Array(dest)
                : new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength);
            view.set(payload);
          },
        } as unknown as EncodedAudioChunk;

        const meta: EncodedAudioChunkMetadata | undefined = !this.sentMeta
          ? {
              decoderConfig: {
                codec: "mp4a.40.2",
                sampleRate: data.sampleRate,
                numberOfChannels: data.numberOfChannels,
                description: buildAacAudioSpecificConfig(data.sampleRate, data.numberOfChannels),
              },
            }
          : undefined;
        this.sentMeta = true;
        this.output(chunk, meta);
      }

      async flush(): Promise<void> {}
      close(): void {
        this.state = "closed";
      }
    }

    let videoController!: ReadableStreamDefaultController<FakeVideoFrame>;
    let audioController!: ReadableStreamDefaultController<FakeAudioData>;
    const videoReadable = new ReadableStream<FakeVideoFrame>({
      start(c) {
        videoController = c;
      },
    });
    const audioReadable = new ReadableStream<FakeAudioData>({
      start(c) {
        audioController = c;
      },
    });

    class FakeMediaStreamTrackProcessor {
      readonly readable: ReadableStream<unknown>;
      constructor({ track }: { track: { kind: string } }) {
        this.readable = track.kind === "video" ? videoReadable : audioReadable;
      }
    }

    stubGlobal("VideoFrame", FakeVideoFrame);
    stubGlobal("AudioData", FakeAudioData);
    stubGlobal("VideoEncoder", FakeVideoEncoder);
    stubGlobal("AudioEncoder", FakeAudioEncoder);
    stubGlobal("MediaStreamTrackProcessor", FakeMediaStreamTrackProcessor);

    const fakeStream = {
      getVideoTracks: () => [
        {
          kind: "video",
          getSettings: () => ({ width: 640, height: 360, frameRate: 30 }),
        },
      ],
      getAudioTracks: () => [{ kind: "audio", getSettings: () => ({}) }],
    } as unknown as MediaStream;

    const events: string[] = [];
    const initSegments: Uint8Array[] = [];
    const fragments: RecordedFragment[] = [];

    const handle = await startRecording(fakeStream, {
      onInit(bytes) {
        events.push("init");
        initSegments.push(bytes);
      },
      async onFragment(frag) {
        // Verify async callback ordering is awaited before subsequent fragments and stop()
        await new Promise((r) => setTimeout(r, 2));
        events.push(`frag:${frag.index}`);
        fragments.push(frag);
      },
    });

    // Feed 6.2s of video (186 frames @ 30fps) + aligned 48kHz audio blocks
    const baseTsUs = 10_000_000;
    let audioSampleCursor = 0;
    for (let f = 0; f < 186; f++) {
      const tsUs = baseTsUs + Math.round((f * 1_000_000) / 30);
      videoController.enqueue(new FakeVideoFrame({ timestamp: tsUs }));

      const targetAudioSamples = Math.floor(((f + 1) / 30) * 48000);
      while (audioSampleCursor + 1024 <= targetAudioSamples) {
        const aTsUs = baseTsUs + Math.round((audioSampleCursor * 1_000_000) / 48000);
        audioController.enqueue(
          new FakeAudioData({
            format: "f32-planar",
            sampleRate: 48000,
            numberOfFrames: 1024,
            numberOfChannels: 1,
            timestamp: aTsUs,
            data: new Float32Array(1024),
          }),
        );
        audioSampleCursor += 1024;
      }
    }
    videoController.close();
    audioController.close();

    // Let stream readers drain before stopping
    await new Promise((r) => setTimeout(r, 30));

    const mp4Bytes = await handle.stop();
    const mp4BytesSecondCall = await handle.stop();
    expect(mp4BytesSecondCall).toBe(mp4Bytes);

    // Forced keyframes at 0.0s, 2.0s, 4.0s, 6.0s (indices 0, 60, 120, 180)
    const keyTimestamps = encodedKeyFlags.filter((e) => e.keyFrame).map((e) => e.timestamp);
    expect(keyTimestamps).toEqual([0, 2_000_000, 4_000_000, 6_000_000]);

    // onInit fired once before frag:0, followed by 4 ordered fragments
    expect(initSegments).toHaveLength(1);
    expect(events).toEqual(["init", "frag:0", "frag:1", "frag:2", "frag:3"]);
    expect(fragments.map((f) => [f.index, f.start_ms, f.end_ms, f.startsWithKey])).toEqual([
      [0, 0, 2000, true],
      [1, 2000, 4000, true],
      [2, 4000, 6000, true],
      [3, 6000, 6200, true],
    ]);
    for (const frag of fragments) {
      expect(frag.videoFrames).toBeGreaterThan(0);
      expect(frag.audioFrames).toBeGreaterThan(0);
    }

    // Final concatenated MP4 has ftyp + moov + 4x (moof + mdat) bit-identical to live fragments
    const topBoxes = parseBoxes(mp4Bytes);
    expect(topBoxes.map((b) => b.type)).toEqual([
      "ftyp",
      "moov",
      "moof",
      "mdat",
      "moof",
      "mdat",
      "moof",
      "mdat",
      "moof",
      "mdat",
    ]);
    const extracted = extractMoofMdatSlices(mp4Bytes);
    expect(extracted).toHaveLength(4);
    for (let i = 0; i < 4; i++) {
      expect(extracted[i]).toEqual(fragments[i].bytes);
    }

    expect(handle.getCodecInfo()).toEqual({
      video: "avc1.42001f",
      width: 640,
      height: 360,
      fps: 30,
      audio: "aac 48000Hz 1ch",
    });
  });
});
