/**
 * Zero-dependency ISO-BMFF Fragmented MP4 (fMP4) muxer for WebCodecs.
 *
 * Emits:
 *   - Init segment: `ftyp + moov` (with `mvex/trex`, plus `mvex/mehd` when
 *     `totalDurationMs > 0`).
 *   - Fragments:    one self-contained `(moof + mdat)` pair per 2.0s chunk
 *     containing both video (track 1, H.264/avc1) and audio (track 2,
 *     AAC/mp4a or Opus).
 *
 * Protocol invariant (`packages/schema/manifest.ts`):
 *   Each fragment's `bytes` is the exact `moof_n || mdat_n` byte slice
 *   concatenated verbatim into the final `.mp4` file, using `moof`-relative
 *   `trun.data_offset` (`tfhd` flag `0x020000` default-base-is-moof). Rebuilding
 *   the init segment on stop with final duration metadata never alters any
 *   fragment byte, so live SHA-256 hashes match post-capture box-walker replay
 *   bit-for-bit.
 */

const TEXT_ENCODER = new TextEncoder();

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000,
  24000, 22050, 16000, 12000, 11025, 8000, 7350,
] as const;

export type AudioMuxCodec = "aac" | "opus";

export interface AudioTrackConfig {
  codec?: AudioMuxCodec;
  sampleRate: number;
  channelCount: number;
  bitrate?: number;
  description?: Uint8Array | null;
}

export interface NormalizedAudioTrackConfig {
  codec: AudioMuxCodec;
  sampleRate: number;
  channelCount: number;
  bitrate: number;
  description: Uint8Array | null;
}

export interface Fmp4MuxerConfig {
  width: number;
  height: number;
  fps?: number;
  videoTimescale?: number;
  /** Raw AVCDecoderConfigurationRecord bytes from `VideoEncoder` metadata. */
  avcC: Uint8Array;
  audio?: AudioTrackConfig | null;
}

export interface VideoSampleInput {
  data: Uint8Array;
  /** Sample duration in `videoTimescale` ticks (default 90000 Hz). */
  duration: number;
  /** True for an IDR keyframe (sync sample). */
  isKey: boolean;
}

export interface AudioSampleInput {
  data: Uint8Array;
  /** Sample duration in `audio.sampleRate` ticks (e.g. 1024 for AAC-LC). */
  duration: number;
}

export interface CreateFragmentInput {
  videoSamples: readonly VideoSampleInput[];
  audioSamples?: readonly AudioSampleInput[];
  /** Base decode time in `videoTimescale` ticks. */
  videoBaseDecodeTime: number;
  /** Base decode time in `audio.sampleRate` ticks. */
  audioBaseDecodeTime?: number;
}

export interface MuxedFragment {
  /** 1-based `mfhd.sequence_number`. */
  sequenceNumber: number;
  /** Exact `moof || mdat` byte slice. */
  bytes: Uint8Array<ArrayBuffer>;
  moofSize: number;
  mdatSize: number;
}

function ascii(str: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function u16(v: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v >>> 0, false);
  return b;
}

function u32(v: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function i32(v: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, v | 0, false);
  return b;
}

function u64(v: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(Math.max(0, Math.round(v))), false);
  return b;
}

function concat(...arrays: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const a of arrays) total += a.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

function box(type: string, ...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let payloadSize = 0;
  for (const p of parts) payloadSize += p.byteLength;
  const totalSize = 8 + payloadSize;
  const out = new Uint8Array(totalSize);
  new DataView(out.buffer).setUint32(0, totalSize, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  let offset = 8;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function fullBox(
  type: string,
  version: number,
  flags: number,
  ...parts: readonly Uint8Array[]
): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array([
    version & 0xff,
    (flags >>> 16) & 0xff,
    (flags >>> 8) & 0xff,
    flags & 0xff,
  ]);
  return box(type, header, ...parts);
}

const UNITY_MATRIX = concat(
  u32(0x00010000), u32(0), u32(0),
  u32(0), u32(0x00010000), u32(0),
  u32(0), u32(0), u32(0x40000000),
);

/**
 * Build a 2-byte MPEG-4 AudioSpecificConfig for AAC-LC when WebCodecs does not
 * supply `decoderConfig.description`.
 */
export function buildAacAudioSpecificConfig(
  sampleRate: number,
  channelCount: number,
): Uint8Array<ArrayBuffer> {
  const freqIdx = (AAC_SAMPLE_RATES as readonly number[]).indexOf(sampleRate);
  if (freqIdx === -1) {
    throw new Error(`Unsupported AAC sampleRate: ${sampleRate}`);
  }
  const objectType = 2; // AAC-LC
  const b0 = ((objectType & 0x1f) << 3) | ((freqIdx & 0x0e) >> 1);
  const b1 = ((freqIdx & 0x01) << 7) | ((channelCount & 0x0f) << 3);
  return new Uint8Array([b0, b1]);
}

function encodeDescriptorLength(len: number): Uint8Array<ArrayBuffer> {
  if (len < 0x80) return new Uint8Array([len]);
  const bytes: number[] = [];
  let v = len;
  while (v > 0) {
    bytes.unshift(v & 0x7f);
    v >>>= 7;
  }
  for (let i = 0; i < bytes.length - 1; i++) bytes[i] |= 0x80;
  return new Uint8Array(bytes);
}

function descriptor(tag: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat(new Uint8Array([tag]), encodeDescriptorLength(payload.byteLength), payload);
}

function buildEsdsBox(audioSpecificConfig: Uint8Array, bitrate = 128000): Uint8Array<ArrayBuffer> {
  const decSpecificInfo = descriptor(0x05, audioSpecificConfig);
  const decConfigPayload = concat(
    new Uint8Array([
      0x40, // objectTypeIndication: MPEG-4 Audio
      0x15, // streamType=5 (audio) << 2 | upstream=0 | reserved=1
      0x00, 0x00, 0x00, // bufferSizeDB
    ]),
    u32(bitrate), // maxBitrate
    u32(bitrate), // avgBitrate
    decSpecificInfo,
  );
  const decConfig = descriptor(0x04, decConfigPayload);
  const slConfig = descriptor(0x06, new Uint8Array([0x02]));
  const esPayload = concat(
    new Uint8Array([0x00, 0x02, 0x00]), // ES_ID=2, flags=0
    decConfig,
    slConfig,
  );
  return fullBox("esds", 0, 0, descriptor(0x03, esPayload));
}

function buildDopsBox(
  sampleRate: number,
  channelCount: number,
  preSkip = 312,
): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(11);
  const dv = new DataView(payload.buffer);
  payload[0] = 0; // version
  payload[1] = channelCount & 0xff;
  dv.setUint16(2, preSkip, false);
  dv.setUint32(4, sampleRate >>> 0, false);
  dv.setInt16(8, 0, false); // output gain
  payload[10] = 0; // channel mapping family 0
  return box("dOps", payload);
}

function buildDinf(): Uint8Array<ArrayBuffer> {
  const urlBox = fullBox("url ", 0, 1); // self-contained
  const dref = fullBox("dref", 0, 0, u32(1), urlBox);
  return box("dinf", dref);
}

function buildEmptySampleTables(stsd: Uint8Array): Uint8Array<ArrayBuffer> {
  return box(
    "stbl",
    stsd,
    fullBox("stts", 0, 0, u32(0)),
    fullBox("stsc", 0, 0, u32(0)),
    fullBox("stsz", 0, 0, u32(0), u32(0)),
    fullBox("stco", 0, 0, u32(0)),
  );
}

interface VideoTrakParams {
  width: number;
  height: number;
  timescale: number;
  avcC: Uint8Array;
  durationMs: number;
}

function buildVideoTrak({
  width,
  height,
  timescale,
  avcC,
  durationMs,
}: VideoTrakParams): Uint8Array<ArrayBuffer> {
  const tkhd = fullBox(
    "tkhd",
    0,
    0x000003, // enabled | in_movie
    u32(0), u32(0), // creation, modification
    u32(1), // track_ID = 1
    u32(0), // reserved
    u32(Math.round(durationMs)), // duration in movie timescale (1000)
    new Uint8Array(8), // reserved
    u16(0), u16(0), // layer, alternate_group
    u16(0), u16(0), // volume=0, reserved
    UNITY_MATRIX,
    u32((width << 16) >>> 0),
    u32((height << 16) >>> 0),
  );

  const mdhd = fullBox(
    "mdhd",
    0,
    0,
    u32(0), u32(0),
    u32(timescale),
    u32(0), // duration=0 for fragmented tracks
    u16(0x55c4), // 'und'
    u16(0),
  );

  const hdlr = fullBox(
    "hdlr",
    0,
    0,
    u32(0),
    ascii("vide"),
    new Uint8Array(12),
    TEXT_ENCODER.encode("VideoHandler\0"),
  );

  const avc1 = box(
    "avc1",
    new Uint8Array(6), // reserved
    u16(1), // data_reference_index
    new Uint8Array(16), // pre_defined + reserved
    u16(width),
    u16(height),
    u32(0x00480000), // 72 dpi horiz
    u32(0x00480000), // 72 dpi vert
    u32(0), // reserved
    u16(1), // frame_count
    new Uint8Array(32), // compressorname
    u16(0x0018), // depth = 24
    u16(0xffff), // pre_defined = -1
    box("avcC", avcC),
  );

  const stsd = fullBox("stsd", 0, 0, u32(1), avc1);
  const vmhd = fullBox("vmhd", 0, 1, new Uint8Array(8));
  const minf = box("minf", vmhd, buildDinf(), buildEmptySampleTables(stsd));
  const mdia = box("mdia", mdhd, hdlr, minf);
  return box("trak", tkhd, mdia);
}

interface AudioTrakParams extends NormalizedAudioTrackConfig {
  durationMs: number;
}

function buildAudioTrak({
  codec,
  sampleRate,
  channelCount,
  bitrate,
  description,
  durationMs,
}: AudioTrakParams): Uint8Array<ArrayBuffer> {
  const tkhd = fullBox(
    "tkhd",
    0,
    0x000003,
    u32(0), u32(0),
    u32(2), // track_ID = 2
    u32(0),
    u32(Math.round(durationMs)),
    new Uint8Array(8),
    u16(0), u16(0),
    u16(0x0100), u16(0), // volume = 1.0
    UNITY_MATRIX,
    u32(0), u32(0),
  );

  const mdhd = fullBox(
    "mdhd",
    0,
    0,
    u32(0), u32(0),
    u32(sampleRate),
    u32(0),
    u16(0x55c4),
    u16(0),
  );

  const hdlr = fullBox(
    "hdlr",
    0,
    0,
    u32(0),
    ascii("soun"),
    new Uint8Array(12),
    TEXT_ENCODER.encode("SoundHandler\0"),
  );

  let sampleEntry: Uint8Array<ArrayBuffer>;
  if (codec === "opus") {
    sampleEntry = box(
      "Opus",
      new Uint8Array(6),
      u16(1),
      new Uint8Array(8),
      u16(channelCount),
      u16(16),
      u16(0), u16(0),
      u32((sampleRate << 16) >>> 0),
      buildDopsBox(sampleRate, channelCount),
    );
  } else {
    const asc =
      description && description.byteLength >= 2
        ? new Uint8Array(description)
        : buildAacAudioSpecificConfig(sampleRate, channelCount);
    sampleEntry = box(
      "mp4a",
      new Uint8Array(6),
      u16(1),
      new Uint8Array(8),
      u16(channelCount),
      u16(16),
      u16(0), u16(0),
      u32((sampleRate << 16) >>> 0),
      buildEsdsBox(asc, bitrate),
    );
  }

  const stsd = fullBox("stsd", 0, 0, u32(1), sampleEntry);
  const smhd = fullBox("smhd", 0, 0, new Uint8Array(4));
  const minf = box("minf", smhd, buildDinf(), buildEmptySampleTables(stsd));
  const mdia = box("mdia", mdhd, hdlr, minf);
  return box("trak", tkhd, mdia);
}

function buildVideoTraf(
  samples: readonly VideoSampleInput[],
  baseDecodeTime: number,
  dataOffset: number,
): Uint8Array<ArrayBuffer> {
  // tfhd: flags = 0x020000 (default-base-is-moof)
  const tfhd = fullBox("tfhd", 0, 0x020000, u32(1));
  // tfdt: version 1 (64-bit baseMediaDecodeTime)
  const tfdt = fullBox("tfdt", 1, 0, u64(baseDecodeTime));

  // trun: flags = 0x000701 (data-offset | sample-duration | sample-size | sample-flags)
  const entryBuf = new Uint8Array(samples.length * 12);
  const dv = new DataView(entryBuf.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const base = i * 12;
    dv.setUint32(base, Math.max(1, Math.round(s.duration)) >>> 0, false);
    dv.setUint32(base + 4, s.data.byteLength >>> 0, false);
    // Sync sample (IDR keyframe): depends_on=2, is_non_sync=0 -> 0x02000000
    // Non-sync sample:            depends_on=1, is_non_sync=1 -> 0x01010000
    dv.setUint32(base + 8, s.isKey ? 0x02000000 : 0x01010000, false);
  }

  const trun = fullBox("trun", 0, 0x000701, u32(samples.length), i32(dataOffset), entryBuf);
  return box("traf", tfhd, tfdt, trun);
}

function buildAudioTraf(
  samples: readonly AudioSampleInput[],
  baseDecodeTime: number,
  dataOffset: number,
): Uint8Array<ArrayBuffer> {
  const tfhd = fullBox("tfhd", 0, 0x020000, u32(2));
  const tfdt = fullBox("tfdt", 1, 0, u64(baseDecodeTime));

  // trun: flags = 0x000301 (data-offset | sample-duration | sample-size)
  const entryBuf = new Uint8Array(samples.length * 8);
  const dv = new DataView(entryBuf.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const base = i * 8;
    dv.setUint32(base, Math.max(1, Math.round(s.duration)) >>> 0, false);
    dv.setUint32(base + 4, s.data.byteLength >>> 0, false);
  }

  const trun = fullBox("trun", 0, 0x000301, u32(samples.length), i32(dataOffset), entryBuf);
  return box("traf", tfhd, tfdt, trun);
}

export class Fmp4Muxer {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly videoTimescale: number;
  readonly avcC: Uint8Array<ArrayBuffer>;
  readonly audio: NormalizedAudioTrackConfig | null;
  sequenceNumber = 0;

  constructor(config: Fmp4MuxerConfig) {
    this.width = config.width;
    this.height = config.height;
    this.fps = config.fps ?? 30;
    this.videoTimescale = config.videoTimescale ?? 90000;
    this.avcC = new Uint8Array(config.avcC);
    this.audio = config.audio
      ? {
          codec: config.audio.codec ?? "aac",
          sampleRate: config.audio.sampleRate,
          channelCount: config.audio.channelCount,
          bitrate: config.audio.bitrate ?? 128000,
          description: config.audio.description ? new Uint8Array(config.audio.description) : null,
        }
      : null;
  }

  /**
   * Build `ftyp + moov`. Passing `totalDurationMs > 0` on stop populates
   * `mvhd.duration`, `tkhd.duration`, and `mvex/mehd` so players show accurate
   * duration and seeking without altering any `moof + mdat` bytes.
   */
  buildInitSegment(totalDurationMs = 0): Uint8Array<ArrayBuffer> {
    const ftyp = box(
      "ftyp",
      ascii("isom"),
      u32(0x00000200),
      ascii("isom"),
      ascii("iso6"),
      ascii("iso2"),
      ascii("avc1"),
      ascii("mp41"),
    );

    const hasAudio = this.audio !== null;
    const mvhd = fullBox(
      "mvhd",
      0,
      0,
      u32(0), u32(0),
      u32(1000), // movie timescale = ms
      u32(Math.round(totalDurationMs)),
      u32(0x00010000), // rate = 1.0
      u16(0x0100), // volume = 1.0
      new Uint8Array(10),
      UNITY_MATRIX,
      new Uint8Array(24),
      u32(hasAudio ? 3 : 2),
    );

    const videoTrak = buildVideoTrak({
      width: this.width,
      height: this.height,
      timescale: this.videoTimescale,
      avcC: this.avcC,
      durationMs: totalDurationMs,
    });

    const mvexParts: Uint8Array<ArrayBuffer>[] = [];
    if (totalDurationMs > 0) {
      mvexParts.push(fullBox("mehd", 0, 0, u32(Math.round(totalDurationMs))));
    }
    mvexParts.push(
      fullBox(
        "trex",
        0,
        0,
        u32(1),
        u32(1),
        u32(Math.round(this.videoTimescale / this.fps)),
        u32(0),
        u32(0x01010000),
      ),
    );

    const moovParts: Uint8Array<ArrayBuffer>[] = [mvhd, videoTrak];
    if (this.audio !== null) {
      moovParts.push(
        buildAudioTrak({
          ...this.audio,
          durationMs: totalDurationMs,
        }),
      );
      mvexParts.push(
        fullBox(
          "trex",
          0,
          0,
          u32(2),
          u32(1),
          u32(this.audio.codec === "opus" ? 960 : 1024),
          u32(0),
          u32(0x02000000),
        ),
      );
    }

    moovParts.push(box("mvex", ...mvexParts));
    const moov = box("moov", ...moovParts);
    return concat(ftyp, moov);
  }

  /**
   * Build one self-contained `moof + mdat` fragment pair.
   */
  createFragment({
    videoSamples,
    audioSamples = [],
    videoBaseDecodeTime,
    audioBaseDecodeTime = 0,
  }: CreateFragmentInput): MuxedFragment {
    if (!videoSamples.length && !audioSamples.length) {
      throw new Error("Cannot create empty fragment");
    }

    this.sequenceNumber += 1;
    const seq = this.sequenceNumber;
    const includeAudio = this.audio !== null && audioSamples.length > 0;

    let videoPayloadBytes = 0;
    for (const s of videoSamples) videoPayloadBytes += s.data.byteLength;

    const buildMoof = (videoOffset: number, audioOffset: number): Uint8Array<ArrayBuffer> => {
      const parts: Uint8Array<ArrayBuffer>[] = [fullBox("mfhd", 0, 0, u32(seq))];
      if (videoSamples.length > 0) {
        parts.push(buildVideoTraf(videoSamples, videoBaseDecodeTime, videoOffset));
      }
      if (includeAudio) {
        parts.push(buildAudioTraf(audioSamples, audioBaseDecodeTime, audioOffset));
      }
      return box("moof", ...parts);
    };

    // Pass 1: measure exact moof size, then compute exact data_offset into mdat.
    const moofSize = buildMoof(0, 0).byteLength;
    const videoDataOffset = moofSize + 8;
    const audioDataOffset = moofSize + 8 + videoPayloadBytes;
    const moof = buildMoof(videoDataOffset, audioDataOffset);

    if (moof.byteLength !== moofSize) {
      throw new Error(`Unexpected moof size drift: ${moof.byteLength} !== ${moofSize}`);
    }

    const mdatPayloads: Uint8Array[] = [];
    for (const s of videoSamples) mdatPayloads.push(s.data);
    if (includeAudio) {
      for (const s of audioSamples) mdatPayloads.push(s.data);
    }
    const mdat = box("mdat", ...mdatPayloads);
    const bytes = concat(moof, mdat);

    return {
      sequenceNumber: seq,
      bytes,
      moofSize: moof.byteLength,
      mdatSize: mdat.byteLength,
    };
  }
}
