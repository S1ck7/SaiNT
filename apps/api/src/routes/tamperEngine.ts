/**
 * Fragment-splicing FFmpeg tamper engine for Humanity Protocol 2080.
 *
 * Preserves `[ftyp][moov]` and every untouched `(moof + mdat)` fragment verbatim so
 * untouched blocks continue to hash identically in `verifyMp4Buffer`, while applying
 * targeted attacks to ONLY the hit 2-second fragment and re-appending the original
 * `uuid` proof box at EOF:
 *
 * - `swap-audio`   (00:04-00:06 -> block #3, index 2): replaces Track 2 audio in the
 *   target fragment with deterministic FFmpeg-encoded AAC/Opus dual-tone tamper audio
 *   (synthesized as bounded 16-bit integer PCM so float NaN/Inf is impossible, and
 *   cached per `(codec, sampleRate, channels)` so repeat calls complete in <5ms)
 *   while keeping Track 1 video samples byte-identical.
 * - `modify-frame` (00:04-00:06 -> block #3, index 2): draws a visible crimson/white
 *   tamper overlay with FFmpeg (`drawbox`) and re-encodes Track 1 video using H.264
 *   Baseline (`-preset ultrafast -tune zerolatency -x264-params sps-id=1`) + inline
 *   AVCC SPS/PPS on the IDR frame (leaving original `sps-id=0` intact for subsequent
 *   untouched fragments), keeping Track 2 audio byte-identical.
 * - `splice-cut`   (remove 00:03-00:04 -> block #2, index 1): trims the second half
 *   (`00:03-00:04`) out of block #2 (`00:02-00:04`) directly on parsed ISO-BMFF
 *   samples (<5ms, zero re-encode; safe for H.264 Baseline without B-frames),
 *   leaving blocks #1, #3, #4 byte-identical.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PROOF_UUID_HEX } from "@hp/schema";
import {
  concatBytes,
  extractFragments,
  walkTopLevelBoxes,
  type Mp4Box,
  type Mp4Fragment,
} from "@hp/core";

const execFileAsync = promisify(execFile);

export const SUPPORTED_TAMPER_ATTACKS = [
  "swap-audio",
  "modify-frame",
  "splice-cut",
  "tiktok-reencode",
] as const;
export type SupportedTamperAttack = (typeof SUPPORTED_TAMPER_ATTACKS)[number];

export interface TamperResult {
  mp4: Uint8Array;
  affectedChunks: number[];
}

export class TamperInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TamperInputError";
  }
}

interface ChildBox {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
  payload: Uint8Array;
}

interface MoovTrackInfo {
  trackId: number;
  handlerType: string; // "vide" | "soun"
  timescale: number;
  width?: number;
  height?: number;
  audioCodec?: "aac" | "opus";
  channelCount?: number;
  defaultSampleDuration: number;
  defaultSampleSize: number;
  defaultSampleFlags: number;
}

interface ParsedSample {
  data: Uint8Array;
  duration: number;
  flags: number;
}

interface ParsedTraf {
  trackId: number;
  baseDecodeTime: number;
  samples: ParsedSample[];
}

interface ParsedFragment {
  sequenceNumber: number;
  video: ParsedTraf | null;
  audio: ParsedTraf | null;
}

/**
 * In-memory cache of deterministic encoded tamper audio samples keyed by
 * `${codec}:${sampleRate}:${channels}`. Avoids repeated FFmpeg spawns for
 * `swap-audio` while staying 100% valid AAC-LC / Opus packets.
 */
const swapAudioSampleCache = new Map<string, Promise<ParsedSample[]>>();

// ---------------------------------------------------------------- binary utils

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function i32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, v | 0, false);
  return b;
}

function u64(v: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(Math.max(0, Math.round(v))), false);
  return b;
}

function makeBox(type: string, ...parts: Uint8Array[]): Uint8Array {
  let payloadLen = 0;
  for (const p of parts) payloadLen += p.byteLength;
  const total = 8 + payloadLen;
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, total, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  let off = 8;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function makeFullBox(type: string, version: number, flags: number, ...parts: Uint8Array[]): Uint8Array {
  const header = new Uint8Array([
    version & 0xff,
    (flags >>> 16) & 0xff,
    (flags >>> 8) & 0xff,
    flags & 0xff,
  ]);
  return makeBox(type, header, ...parts);
}

function parseChildren(buf: Uint8Array, start = 0, end = buf.byteLength): ChildBox[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: ChildBox[] = [];
  let off = start;
  while (off + 8 <= end) {
    let size = dv.getUint32(off, false);
    const type = String.fromCharCode(buf[off + 4]!, buf[off + 5]!, buf[off + 6]!, buf[off + 7]!);
    let headerSize = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = Number(dv.getBigUint64(off + 8, false));
      headerSize = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < headerSize || off + size > end) break;
    out.push({
      type,
      offset: off,
      size,
      headerSize,
      payload: buf.subarray(off + headerSize, off + size),
    });
    off += size;
  }
  return out;
}

function findChild(children: ChildBox[], type: string): ChildBox | undefined {
  return children.find((c) => c.type === type);
}

function readAscii(buf: Uint8Array, off: number, len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) s += String.fromCharCode(buf[off + i]!);
  return s;
}

// ---------------------------------------------------------------- moov / moof inspection

function parseMoovTracks(moovPayload: Uint8Array): Map<number, MoovTrackInfo> {
  const tracks = new Map<number, MoovTrackInfo>();
  const moovChildren = parseChildren(moovPayload);

  const trexDefaults = new Map<number, { duration: number; size: number; flags: number }>();
  const mvex = findChild(moovChildren, "mvex");
  if (mvex) {
    for (const child of parseChildren(mvex.payload)) {
      if (child.type === "trex" && child.payload.byteLength >= 24) {
        const dv = new DataView(child.payload.buffer, child.payload.byteOffset, child.payload.byteLength);
        const trackId = dv.getUint32(4, false);
        trexDefaults.set(trackId, {
          duration: dv.getUint32(12, false),
          size: dv.getUint32(16, false),
          flags: dv.getUint32(20, false),
        });
      }
    }
  }

  for (const trak of moovChildren.filter((c) => c.type === "trak")) {
    const trakChildren = parseChildren(trak.payload);
    const tkhd = findChild(trakChildren, "tkhd");
    const mdia = findChild(trakChildren, "mdia");
    if (!tkhd || !mdia) continue;

    const tkhdDv = new DataView(tkhd.payload.buffer, tkhd.payload.byteOffset, tkhd.payload.byteLength);
    const tkhdVer = tkhd.payload[0]!;
    const trackId = tkhdDv.getUint32(tkhdVer === 1 ? 20 : 12, false);

    const mdiaChildren = parseChildren(mdia.payload);
    const mdhd = findChild(mdiaChildren, "mdhd");
    const hdlr = findChild(mdiaChildren, "hdlr");
    const minf = findChild(mdiaChildren, "minf");
    if (!mdhd || !hdlr) continue;

    const mdhdDv = new DataView(mdhd.payload.buffer, mdhd.payload.byteOffset, mdhd.payload.byteLength);
    const mdhdVer = mdhd.payload[0]!;
    const timescale = mdhdDv.getUint32(mdhdVer === 1 ? 20 : 12, false);
    const handlerType = readAscii(hdlr.payload, 8, 4);

    const defaults = trexDefaults.get(trackId) ?? { duration: 1, size: 0, flags: 0 };
    const info: MoovTrackInfo = {
      trackId,
      handlerType,
      timescale,
      defaultSampleDuration: defaults.duration,
      defaultSampleSize: defaults.size,
      defaultSampleFlags: defaults.flags,
    };

    if (minf) {
      const stbl = findChild(parseChildren(minf.payload), "stbl");
      const stsd = stbl ? findChild(parseChildren(stbl.payload), "stsd") : undefined;
      if (stsd && stsd.payload.byteLength > 8) {
        const entries = parseChildren(stsd.payload, 8);
        const entry = entries[0];
        if (entry) {
          const eDv = new DataView(entry.payload.buffer, entry.payload.byteOffset, entry.payload.byteLength);
          if (handlerType === "vide" && entry.payload.byteLength >= 28) {
            info.width = eDv.getUint16(24, false);
            info.height = eDv.getUint16(26, false);
          } else if (handlerType === "soun" && entry.payload.byteLength >= 20) {
            info.channelCount = eDv.getUint16(16, false) || 1;
            info.audioCodec = entry.type === "Opus" ? "opus" : "aac";
          }
        }
      }
    }

    tracks.set(trackId, info);
  }

  return tracks;
}

function extractAvcCFromMoov(moovPayload: Uint8Array): Uint8Array | null {
  for (const trak of parseChildren(moovPayload).filter((c) => c.type === "trak")) {
    const mdia = findChild(parseChildren(trak.payload), "mdia");
    const minf = mdia ? findChild(parseChildren(mdia.payload), "minf") : undefined;
    const stbl = minf ? findChild(parseChildren(minf.payload), "stbl") : undefined;
    const stsd = stbl ? findChild(parseChildren(stbl.payload), "stsd") : undefined;
    if (!stsd || stsd.payload.byteLength <= 8) continue;
    for (const entry of parseChildren(stsd.payload, 8)) {
      if (entry.type === "avc1" || entry.type === "avc3") {
        const avcC = findChild(parseChildren(entry.payload, 78), "avcC");
        if (avcC) return avcC.payload;
      }
    }
  }
  return null;
}

function avcCToLengthPrefixedParamSets(avcC: Uint8Array): Uint8Array {
  if (avcC.byteLength < 7) return new Uint8Array(0);
  const dv = new DataView(avcC.buffer, avcC.byteOffset, avcC.byteLength);
  const parts: Uint8Array[] = [];
  let off = 5;
  const numSps = avcC[off++]! & 0x1f;
  for (let i = 0; i < numSps && off + 2 <= avcC.byteLength; i++) {
    const len = dv.getUint16(off, false);
    off += 2;
    if (off + len > avcC.byteLength) break;
    parts.push(u32(len), avcC.subarray(off, off + len));
    off += len;
  }
  if (off < avcC.byteLength) {
    const numPps = avcC[off++]!;
    for (let i = 0; i < numPps && off + 2 <= avcC.byteLength; i++) {
      const len = dv.getUint16(off, false);
      off += 2;
      if (off + len > avcC.byteLength) break;
      parts.push(u32(len), avcC.subarray(off, off + len));
      off += len;
    }
  }
  return concatBytes(...parts);
}

function parseFragment(fragBytes: Uint8Array, tracks: Map<number, MoovTrackInfo>): ParsedFragment {
  const top = parseChildren(fragBytes);
  const moof = findChild(top, "moof");
  const mdat = findChild(top, "mdat");
  if (!moof || !mdat) {
    throw new TamperInputError("Fragment is missing moof or mdat box");
  }

  const moofChildren = parseChildren(moof.payload);
  const mfhd = findChild(moofChildren, "mfhd");
  const sequenceNumber =
    mfhd && mfhd.payload.byteLength >= 8
      ? new DataView(mfhd.payload.buffer, mfhd.payload.byteOffset, mfhd.payload.byteLength).getUint32(4, false)
      : 1;

  let video: ParsedTraf | null = null;
  let audio: ParsedTraf | null = null;

  for (const traf of moofChildren.filter((c) => c.type === "traf")) {
    const trafChildren = parseChildren(traf.payload);
    const tfhd = findChild(trafChildren, "tfhd");
    const tfdt = findChild(trafChildren, "tfdt");
    const trun = findChild(trafChildren, "trun");
    if (!tfhd || !trun) continue;

    const tfhdDv = new DataView(tfhd.payload.buffer, tfhd.payload.byteOffset, tfhd.payload.byteLength);
    const tfhdFlags =
      (tfhd.payload[1]! << 16) | (tfhd.payload[2]! << 8) | tfhd.payload[3]!;
    const trackId = tfhdDv.getUint32(4, false);
    const trackInfo = tracks.get(trackId);

    let tfhdOff = 8;
    if (tfhdFlags & 0x000001) tfhdOff += 8;
    if (tfhdFlags & 0x000002) tfhdOff += 4;
    let defDur = trackInfo?.defaultSampleDuration ?? 1;
    let defSize = trackInfo?.defaultSampleSize ?? 0;
    let defFlags = trackInfo?.defaultSampleFlags ?? 0;
    if (tfhdFlags & 0x000008) {
      defDur = tfhdDv.getUint32(tfhdOff, false);
      tfhdOff += 4;
    }
    if (tfhdFlags & 0x000010) {
      defSize = tfhdDv.getUint32(tfhdOff, false);
      tfhdOff += 4;
    }
    if (tfhdFlags & 0x000020) {
      defFlags = tfhdDv.getUint32(tfhdOff, false);
    }

    let baseDecodeTime = 0;
    if (tfdt) {
      const tfdtDv = new DataView(tfdt.payload.buffer, tfdt.payload.byteOffset, tfdt.payload.byteLength);
      const tfdtVer = tfdt.payload[0]!;
      baseDecodeTime =
        tfdtVer === 1 ? Number(tfdtDv.getBigUint64(4, false)) : tfdtDv.getUint32(4, false);
    }

    const trunDv = new DataView(trun.payload.buffer, trun.payload.byteOffset, trun.payload.byteLength);
    const trunFlags =
      (trun.payload[1]! << 16) | (trun.payload[2]! << 8) | trun.payload[3]!;
    const sampleCount = trunDv.getUint32(4, false);
    let trunOff = 8;
    let dataOffset = moof.size + mdat.headerSize;
    if (trunFlags & 0x000001) {
      dataOffset = trunDv.getInt32(trunOff, false);
      trunOff += 4;
    }
    let firstSampleFlags = defFlags;
    const hasFirstSampleFlags = Boolean(trunFlags & 0x000004);
    if (hasFirstSampleFlags) {
      firstSampleFlags = trunDv.getUint32(trunOff, false);
      trunOff += 4;
    }

    const hasDur = Boolean(trunFlags & 0x000100);
    const hasSize = Boolean(trunFlags & 0x000200);
    const hasFlags = Boolean(trunFlags & 0x000400);
    const hasCto = Boolean(trunFlags & 0x000800);

    const samples: ParsedSample[] = [];
    let cursor = moof.offset + dataOffset;
    for (let i = 0; i < sampleCount; i++) {
      const duration = hasDur ? trunDv.getUint32(trunOff, false) : defDur;
      if (hasDur) trunOff += 4;
      const size = hasSize ? trunDv.getUint32(trunOff, false) : defSize;
      if (hasSize) trunOff += 4;
      let flags = i === 0 && hasFirstSampleFlags ? firstSampleFlags : defFlags;
      if (hasFlags) {
        flags = trunDv.getUint32(trunOff, false);
        trunOff += 4;
      }
      if (hasCto) trunOff += 4;

      if (cursor < 0 || cursor + size > fragBytes.byteLength) {
        throw new TamperInputError("Sample offset overruns fragment mdat");
      }
      samples.push({
        data: fragBytes.subarray(cursor, cursor + size),
        duration: Math.max(1, duration),
        flags,
      });
      cursor += size;
    }

    const parsed: ParsedTraf = { trackId, baseDecodeTime, samples };
    if (trackInfo?.handlerType === "vide" || (!trackInfo && trackId === 1)) {
      video = parsed;
    } else if (trackInfo?.handlerType === "soun" || (!trackInfo && trackId === 2)) {
      audio = parsed;
    }
  }

  return { sequenceNumber, video, audio };
}

// ---------------------------------------------------------------- moof + mdat builder

function buildTraf(
  trackId: number,
  baseDecodeTime: number,
  samples: ParsedSample[],
  dataOffset: number,
  includeFlags: boolean,
): Uint8Array {
  const tfhd = makeFullBox("tfhd", 0, 0x020000, u32(trackId)); // default-base-is-moof
  const tfdt = makeFullBox("tfdt", 1, 0, u64(baseDecodeTime));

  const stride = includeFlags ? 12 : 8;
  const entries = new Uint8Array(samples.length * stride);
  const dv = new DataView(entries.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const base = i * stride;
    dv.setUint32(base, Math.max(1, Math.round(s.duration)) >>> 0, false);
    dv.setUint32(base + 4, s.data.byteLength >>> 0, false);
    if (includeFlags) {
      dv.setUint32(base + 8, s.flags >>> 0, false);
    }
  }

  const trunFlags = includeFlags ? 0x000701 : 0x000301;
  const trun = makeFullBox("trun", 0, trunFlags, u32(samples.length), i32(dataOffset), entries);
  return makeBox("traf", tfhd, tfdt, trun);
}

function buildFragmentBytes(params: {
  sequenceNumber: number;
  video: ParsedTraf | null;
  audio: ParsedTraf | null;
}): Uint8Array {
  const { sequenceNumber, video, audio } = params;
  const hasVideo = video !== null && video.samples.length > 0;
  const hasAudio = audio !== null && audio.samples.length > 0;
  if (!hasVideo && !hasAudio) {
    throw new TamperInputError("Cannot build empty fragment");
  }

  let videoPayloadBytes = 0;
  if (hasVideo) {
    for (const s of video.samples) videoPayloadBytes += s.data.byteLength;
  }

  const buildMoof = (vOff: number, aOff: number): Uint8Array => {
    const parts: Uint8Array[] = [makeFullBox("mfhd", 0, 0, u32(sequenceNumber))];
    if (hasVideo) {
      parts.push(buildTraf(video.trackId, video.baseDecodeTime, video.samples, vOff, true));
    }
    if (hasAudio) {
      parts.push(buildTraf(audio.trackId, audio.baseDecodeTime, audio.samples, aOff, false));
    }
    return makeBox("moof", ...parts);
  };

  const moofSize = buildMoof(0, 0).byteLength;
  const moof = buildMoof(moofSize + 8, moofSize + 8 + videoPayloadBytes);

  const payloads: Uint8Array[] = [];
  if (hasVideo) for (const s of video.samples) payloads.push(s.data);
  if (hasAudio) for (const s of audio.samples) payloads.push(s.data);
  const mdat = makeBox("mdat", ...payloads);
  return concatBytes(moof, mdat);
}

// ---------------------------------------------------------------- deterministic PCM + FFmpeg helpers

async function runFfmpeg(args: string[]): Promise<void> {
  try {
    await execFileAsync("ffmpeg", ["-y", "-v", "error", ...args], {
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    throw new Error(`FFmpeg failed: ${e.stderr?.trim() || e.message || String(err)}`);
  }
}

/**
 * Generates deterministic 16-bit signed PCM (`s16le`) for a 3.0s alternating dual-tone
 * tamper siren (660Hz <-> 990Hz switching every 250ms). Integer PCM guarantees zero
 * NaN/Inf samples under any FFmpeg version or CPU load.
 */
function buildDeterministicTamperPcm(
  sampleRate: number,
  channels: number,
  durationSec = 3.0,
): Uint8Array {
  const frameCount = Math.max(1024, Math.round(sampleRate * durationSec));
  const buf = new ArrayBuffer(frameCount * channels * 2);
  const dv = new DataView(buf);
  const stepFrames = Math.max(1, Math.round(sampleRate * 0.25));
  const fadeFrames = Math.max(1, Math.round(sampleRate * 0.005));

  for (let i = 0; i < frameCount; i++) {
    const step = Math.floor(i / stepFrames);
    const posInStep = i - step * stepFrames;
    const freq = step % 2 === 0 ? 660 : 990;
    let env = 1.0;
    if (posInStep < fadeFrames) env = posInStep / fadeFrames;
    else if (posInStep > stepFrames - fadeFrames) env = (stepFrames - posInStep) / fadeFrames;
    const sample = Math.round(11_000 * env * Math.sin((2 * Math.PI * freq * i) / sampleRate));
    const clamped = Math.max(-32767, Math.min(32767, sample));
    for (let ch = 0; ch < channels; ch++) {
      dv.setInt16((i * channels + ch) * 2, clamped, true);
    }
  }
  return new Uint8Array(buf);
}

function getCachedTamperAudioSamples(
  codec: "aac" | "opus",
  sampleRate: number,
  channels: number,
): Promise<ParsedSample[]> {
  const key = `${codec}:${sampleRate}:${channels}`;
  const existing = swapAudioSampleCache.get(key);
  if (existing) return existing;

  const task = (async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "hp2080-tone-"));
    try {
      const pcmPath = path.join(tmpDir, "tone.pcm");
      const outPath = path.join(tmpDir, "tone.mp4");
      await writeFile(pcmPath, buildDeterministicTamperPcm(sampleRate, channels, 3.0));

      await runFfmpeg([
        "-f", "s16le",
        "-ar", String(sampleRate),
        "-ac", String(channels),
        "-i", pcmPath,
        "-c:a", codec === "opus" ? "libopus" : "aac",
        "-b:a", codec === "opus" ? "96k" : "128k",
        "-movflags", "+frag_keyframe+empty_moov+default_base_moof",
        "-frag_duration", "10000000",
        outPath,
      ]);

      const outBytes = new Uint8Array(await readFile(outPath));
      const outWalk = walkTopLevelBoxes(outBytes);
      const outMoov = outWalk.boxes.find((b) => b.type === "moov");
      const outFrags = extractFragments(outBytes, outWalk.boxes);
      if (!outMoov || outFrags.length === 0) {
        throw new Error("FFmpeg did not emit an audio fragment for swap-audio");
      }
      const outTracks = parseMoovTracks(
        outBytes.subarray(outMoov.offset + outMoov.headerSize, outMoov.offset + outMoov.size),
      );
      const samples: ParsedSample[] = [];
      for (const f of outFrags) {
        const pf = parseFragment(f.bytes, outTracks);
        if (pf.audio) {
          for (const s of pf.audio.samples) {
            // Detach from outBytes so cached samples keep minimal memory
            samples.push({ data: new Uint8Array(s.data), duration: s.duration, flags: s.flags });
          }
        }
      }
      if (samples.length === 0) {
        throw new Error("FFmpeg produced zero audio samples for swap-audio");
      }
      return samples;
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  })();

  swapAudioSampleCache.set(key, task);
  task.catch(() => swapAudioSampleCache.delete(key));
  return task;
}

// ---------------------------------------------------------------- attack implementations

async function attackSwapAudio(
  parsed: ParsedFragment,
  tracks: Map<number, MoovTrackInfo>,
): Promise<Uint8Array> {
  const audioTrack = [...tracks.values()].find((t) => t.handlerType === "soun");

  if (!parsed.audio || !audioTrack) {
    // Video-only input fallback: inject a benign SEI user-data NALU in fragment video
    if (!parsed.video || parsed.video.samples.length === 0) {
      throw new TamperInputError("Target fragment has no audio or video samples");
    }
    const seiPayload = new Uint8Array([0x06, 0x05, 0x04, 0x54, 0x41, 0x4d, 0x50, 0x80]);
    const modifiedVideoSamples = parsed.video.samples.map((s, idx) =>
      idx === 0 ? { ...s, data: concatBytes(u32(seiPayload.byteLength), seiPayload, s.data) } : s,
    );
    return buildFragmentBytes({
      sequenceNumber: parsed.sequenceNumber,
      video: { ...parsed.video, samples: modifiedVideoSamples },
      audio: null,
    });
  }

  const sampleRate = audioTrack.timescale || 48000;
  const channels = audioTrack.channelCount || 1;
  const codec: "aac" | "opus" = audioTrack.audioCodec === "opus" ? "opus" : "aac";

  const pool = await getCachedTamperAudioSamples(codec, sampleRate, channels);
  const targetCount = Math.max(1, parsed.audio.samples.length);
  const replacement: ParsedSample[] = [];
  for (let i = 0; i < targetCount; i++) {
    replacement.push(pool[i % pool.length]!);
  }

  return buildFragmentBytes({
    sequenceNumber: parsed.sequenceNumber,
    video: parsed.video,
    audio: {
      trackId: parsed.audio.trackId,
      baseDecodeTime: parsed.audio.baseDecodeTime,
      samples: replacement,
    },
  });
}

async function attackModifyFrame(
  initBytes: Uint8Array,
  parsed: ParsedFragment,
  tracks: Map<number, MoovTrackInfo>,
): Promise<Uint8Array> {
  if (!parsed.video || parsed.video.samples.length === 0) {
    throw new TamperInputError("Target fragment has no video samples");
  }
  const videoTrack = [...tracks.values()].find((t) => t.handlerType === "vide");
  const videoTimescale = videoTrack?.timescale ?? 90000;

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "hp2080-modify-"));
  try {
    const zeroedFrag = buildFragmentBytes({
      sequenceNumber: 1,
      video: { ...parsed.video, baseDecodeTime: 0 },
      audio: null,
    });
    const inPath = path.join(tmpDir, "frag-in.mp4");
    const outPath = path.join(tmpDir, "frag-modified.mp4");
    await writeFile(inPath, concatBytes(initBytes, zeroedFrag));

    const vf = [
      "drawbox=x=0:y=0:w=iw:h=ih:color=red@0.95:t=10",
      "drawbox=x=0:y=0:w=iw:h=ih*0.16:color=crimson@0.82:t=fill",
      "drawbox=x=iw*0.15:y=ih*0.42:w=iw*0.70:h=ih*0.16:color=red@0.75:t=fill",
      "drawbox=x=iw*0.20:y=ih*0.47:w=iw*0.60:h=ih*0.06:color=white@0.9:t=fill",
    ].join(",");

    await runFfmpeg([
      "-probesize", "100000",
      "-analyzeduration", "100000",
      "-i", inPath,
      "-an",
      "-vf", vf,
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-tune", "zerolatency",
      "-threads", "2",
      "-profile:v", "baseline",
      "-level", "3.1",
      "-pix_fmt", "yuv420p",
      "-g", "300",
      "-keyint_min", "300",
      "-sc_threshold", "0",
      "-bf", "0",
      "-x264-params", "sps-id=1",
      "-video_track_timescale", String(videoTimescale),
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof",
      "-frag_duration", "10000000",
      outPath,
    ]);

    const outBytes = new Uint8Array(await readFile(outPath));
    const outWalk = walkTopLevelBoxes(outBytes);
    const outMoov = outWalk.boxes.find((b) => b.type === "moov");
    const outFrags = extractFragments(outBytes, outWalk.boxes);
    if (!outMoov || outFrags.length === 0) {
      throw new Error("FFmpeg did not emit a video fragment for modify-frame");
    }

    const outMoovPayload = outBytes.subarray(
      outMoov.offset + outMoov.headerSize,
      outMoov.offset + outMoov.size,
    );
    const outTracks = parseMoovTracks(outMoovPayload);
    const outAvcC = extractAvcCFromMoov(outMoovPayload);
    const inlineParamSets = outAvcC ? avcCToLengthPrefixedParamSets(outAvcC) : new Uint8Array(0);

    const newVideoSamples: ParsedSample[] = [];
    for (const f of outFrags) {
      const pf = parseFragment(f.bytes, outTracks);
      if (pf.video) newVideoSamples.push(...pf.video.samples);
    }
    if (newVideoSamples.length === 0) {
      throw new Error("FFmpeg produced zero video samples for modify-frame");
    }

    if (inlineParamSets.byteLength > 0) {
      newVideoSamples[0] = {
        ...newVideoSamples[0]!,
        data: concatBytes(inlineParamSets, newVideoSamples[0]!.data),
        flags: 0x02000000,
      };
    }
    for (let i = 1; i < newVideoSamples.length; i++) {
      newVideoSamples[i] = { ...newVideoSamples[i]!, flags: 0x01010000 };
    }

    return buildFragmentBytes({
      sequenceNumber: parsed.sequenceNumber,
      video: {
        trackId: parsed.video.trackId,
        baseDecodeTime: parsed.video.baseDecodeTime,
        samples: newVideoSamples,
      },
      audio: parsed.audio,
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Removes the second half (`00:03-00:04`) from block #2 (`00:02-00:04`, index 1) by
 * trimming video & audio samples directly in ISO-BMFF (pure TS, <5ms, zero FFmpeg spawn).
 * Because captures use H.264 Baseline (no B-frames) with an IDR keyframe at sample 0,
 * keeping the prefix `00:02-00:03` stays 100% decodable by Chrome and FFmpeg.
 */
function attackSpliceCut(
  parsed: ParsedFragment,
  tracks: Map<number, MoovTrackInfo>,
): Uint8Array {
  if (!parsed.video || parsed.video.samples.length === 0) {
    throw new TamperInputError("Target fragment has no video samples");
  }

  const videoTrack = [...tracks.values()].find((t) => t.handlerType === "vide");
  const audioTrack = [...tracks.values()].find((t) => t.handlerType === "soun");
  const videoTimescale = videoTrack?.timescale ?? 90000;
  const audioTimescale = audioTrack?.timescale ?? 48000;

  const trimToOneSecond = (samples: ParsedSample[], timescale: number): ParsedSample[] => {
    if (samples.length <= 1) return samples;
    const totalTicks = samples.reduce((sum, s) => sum + s.duration, 0);
    // Target keeping 1.0s (or half the fragment if shorter than 1.2s)
    const keepTicks = Math.min(Math.round(timescale * 1.0), Math.floor(totalTicks * 0.5));
    const kept: ParsedSample[] = [];
    let acc = 0;
    for (const s of samples) {
      if (kept.length > 0 && acc + s.duration > keepTicks) break;
      kept.push(s);
      acc += s.duration;
    }
    // Guarantee at least one tail sample is removed so the cut always mutates the fragment
    if (kept.length >= samples.length) {
      return samples.slice(0, Math.max(1, Math.floor(samples.length / 2)));
    }
    return kept;
  };

  const trimmedVideo = trimToOneSecond(parsed.video.samples, videoTimescale);
  const trimmedAudio =
    parsed.audio && parsed.audio.samples.length > 0
      ? trimToOneSecond(parsed.audio.samples, audioTimescale)
      : null;

  return buildFragmentBytes({
    sequenceNumber: parsed.sequenceNumber,
    video: {
      trackId: parsed.video.trackId,
      baseDecodeTime: parsed.video.baseDecodeTime,
      samples: trimmedVideo,
    },
    audio:
      parsed.audio && trimmedAudio && trimmedAudio.length > 0
        ? {
            trackId: parsed.audio.trackId,
            baseDecodeTime: parsed.audio.baseDecodeTime,
            samples: trimmedAudio,
          }
        : null,
  });
}

/**
 * Simulates a social-media re-encode (TikTok/X, T15): strips the EOF `uuid` proof box,
 * strips metadata, and re-encodes video + audio with FFmpeg so exact fragment hashes vanish
 * and Verifier must recover the source via soft-bind perceptual lookup (`POST /api/lookup-soft`).
 */
async function attackTiktokReencode(
  mp4Bytes: Uint8Array,
  fragmentCount: number,
): Promise<TamperResult> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "hp2080-reencode-"));
  try {
    const inPath = path.join(tmpDir, "in.mp4");
    const outPath = path.join(tmpDir, "reencoded.mp4");
    await writeFile(inPath, mp4Bytes);

    await runFfmpeg([
      "-probesize", "100000",
      "-analyzeduration", "100000",
      "-i", inPath,
      "-map_metadata", "-1",
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-crf", "28",
      "-threads", "2",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "96k",
      "-movflags", "+faststart",
      outPath,
    ]);

    const outBytes = new Uint8Array(await readFile(outPath));
    return {
      mp4: outBytes,
      affectedChunks: Array.from({ length: fragmentCount }, (_, idx) => idx),
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- public API

export function isSupportedTamperAttack(value: string): value is SupportedTamperAttack {
  return (SUPPORTED_TAMPER_ATTACKS as readonly string[]).includes(value);
}

function findLastProofUuidBox(boxes: Mp4Box[]): Mp4Box | null {
  let last: Mp4Box | null = null;
  for (const b of boxes) {
    if (b.type === "uuid" && b.usertype === PROOF_UUID_HEX) last = b;
  }
  return last;
}

/**
 * Applies a tamper attack to an fMP4 buffer, preserving untouched `(moof + mdat)`
 * fragment bytes verbatim and re-appending the original `uuid` proof box (if present) at EOF
 * (except `tiktok-reencode`, which intentionally strips the `uuid` box and re-encodes).
 */
export async function applyTamperAttack(
  mp4Bytes: Uint8Array,
  attack: SupportedTamperAttack,
): Promise<TamperResult> {
  if (mp4Bytes.byteLength < 16) {
    throw new TamperInputError("Request body is too small to be a valid MP4");
  }

  const walk = walkTopLevelBoxes(mp4Bytes);
  if (walk.error) {
    throw new TamperInputError(`Malformed MP4 container: ${walk.error}`);
  }
  const moovBox = walk.boxes.find((b) => b.type === "moov");
  const fragments: Mp4Fragment[] = extractFragments(mp4Bytes, walk.boxes);
  if (!moovBox || fragments.length === 0) {
    throw new TamperInputError(
      "Input MP4 must be a fragmented MP4 with moov and at least one moof+mdat fragment",
    );
  }

  if (attack === "tiktok-reencode") {
    return attackTiktokReencode(mp4Bytes, fragments.length);
  }

  const proofBox = findLastProofUuidBox(walk.boxes);
  const rawProofBox = proofBox
    ? mp4Bytes.subarray(proofBox.offset, proofBox.offset + proofBox.size)
    : null;

  const initBytes = mp4Bytes.subarray(0, fragments[0]!.offset);
  const moovPayload = mp4Bytes.subarray(
    moovBox.offset + moovBox.headerSize,
    moovBox.offset + moovBox.size,
  );
  const tracks = parseMoovTracks(moovPayload);

  const targetIndex =
    attack === "splice-cut"
      ? fragments.length > 1
        ? 1
        : 0
      : fragments.length > 2
        ? 2
        : fragments.length - 1;

  const targetFrag = fragments[targetIndex]!;
  const parsedTarget = parseFragment(targetFrag.bytes, tracks);

  let attackedFragBytes: Uint8Array;
  if (attack === "swap-audio") {
    attackedFragBytes = await attackSwapAudio(parsedTarget, tracks);
  } else if (attack === "modify-frame") {
    attackedFragBytes = await attackModifyFrame(initBytes, parsedTarget, tracks);
  } else {
    attackedFragBytes = attackSpliceCut(parsedTarget, tracks);
  }

  const parts: Uint8Array[] = [initBytes];
  for (let i = 0; i < fragments.length; i++) {
    parts.push(i === targetIndex ? attackedFragBytes : fragments[i]!.bytes);
  }
  if (rawProofBox) {
    parts.push(rawProofBox);
  }

  return {
    mp4: concatBytes(...parts),
    affectedChunks: [targetIndex],
  };
}
