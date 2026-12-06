/**
 * Capture media module (`apps/web/src/features/capture/media`) — D-009 / T18.
 *
 * Pure WebCodecs + ISO-BMFF fMP4 capture pipeline with no UI, no hashing, and
 * no network calls (owned by Capture Studio, T08).
 *
 * Primary API:
 * ```ts
 * import { startRecording } from "./media";
 *
 * const recording = await startRecording(stream, {
 *   onInit(initBytes) {
 *     // Called once with `ftyp + moov` right before fragment #0.
 *   },
 *   async onFragment({ index, start_ms, end_ms, bytes }) {
 *     // Called once per 2.0s `moof + mdat` fragment (strictly in order).
 *     // `bytes` is bit-identical to the slice concatenated into the final .mp4.
 *   },
 *   onError(err) {
 *     // Optional handler for asynchronous WebCodecs / reader errors.
 *   },
 * });
 *
 * // Later, when the user stops recording:
 * const fullMp4Bytes: Uint8Array = await recording.stop();
 * // `fullMp4Bytes` = `ftyp + moov(with duration/mehd) + moof_0 + mdat_0 + ...`
 * // Ready for `appendProofUuidBox(fullMp4Bytes, signedManifest)`.
 * ```
 *
 * Invariants:
 * - Video: H.264 Baseline AVCC (`avc1.42001f` fallback ladder), realtime mode,
 *   forced IDR keyframe every `CHUNK_MS` (2000ms).
 * - Audio: AAC-LC (`mp4a.40.2`, Opus fallback), included as track 2 inside the
 *   same `moof + mdat` fragment when an audio track is present.
 * - Each `onFragment` callback is awaited sequentially before the next fragment
 *   or `stop()` finishes.
 */

export {
  Fmp4Muxer,
  buildAacAudioSpecificConfig,
  type AudioMuxCodec,
  type AudioSampleInput,
  type AudioTrackConfig,
  type CreateFragmentInput,
  type Fmp4MuxerConfig,
  type MuxedFragment,
  type NormalizedAudioTrackConfig,
  type VideoSampleInput,
} from "./fmp4Muxer";

export {
  Fmp4Recorder,
  startRecording,
  type MediaCodecInfo,
  type RecordedFragment,
  type RecordingHandle,
  type StartRecordingOptions,
} from "./recorder";
