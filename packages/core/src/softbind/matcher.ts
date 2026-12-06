import { hammingDistance, isSoftHash } from "./dhash";

/** One entry per second. An empty string preserves the position of missing data. */
export interface SoftFingerprints {
  face_dhashes: string[];
  frame_dhashes: string[];
  audio_fingerprints: string[];
}

export const MIN_VIDEO_COMPARISONS = 3;
export const MAX_FINGERPRINT_SECONDS = 60;
export const MIN_VIDEO_MATCH = 0.88;
export const MIN_MATCH_MARGIN = 0.02;
const MAX_OFFSET_SECONDS = 3;

function similarity(left: unknown, right: unknown): number | undefined {
  if (isSoftHash(left) && isSoftHash(right)) return 1 - hammingDistance(left, right) / 64;
}

function videoLength(value: SoftFingerprints) {
  return Math.max(value.face_dhashes.length, value.frame_dhashes.length);
}

export interface SoftAlignment {
  /** Position in the archived clip that corresponds to second 0 of the query. */
  offset_s: number;
  video_match: number;
  audio_match: number;
  comparisons: number;
}

/** Align a query against an archived clip, allowing up to three seconds of leading trim. */
export function findBestAlignedSequence(query: SoftFingerprints, candidate: SoftFingerprints): SoftAlignment | undefined {
  const count = videoLength(query);
  let usable = 0;
  for (let index = 0; index < count; index++) {
    if (isSoftHash(query.frame_dhashes[index]) || isSoftHash(query.face_dhashes[index])) usable++;
  }
  const minimum = Math.max(MIN_VIDEO_COMPARISONS, Math.ceil(usable * 0.6));
  let best: SoftAlignment | undefined;

  for (let offset = -MAX_OFFSET_SECONDS; offset <= MAX_OFFSET_SECONDS; offset++) {
    let videoTotal = 0;
    let audioTotal = 0;
    let comparisons = 0;
    let audioComparisons = 0;
    for (let index = 0; index < count; index++) {
      const other = index + offset;
      const frame = similarity(query.frame_dhashes[index], candidate.frame_dhashes[other]);
      const face = similarity(query.face_dhashes[index], candidate.face_dhashes[other]);
      const video = frame === undefined || face === undefined
        ? frame ?? face
        : Math.max(frame, 0.75 * face + 0.25 * frame);
      if (video === undefined) continue;
      videoTotal += video;
      comparisons++;

      const audio = similarity(query.audio_fingerprints[index], candidate.audio_fingerprints[other]);
      if (audio !== undefined) {
        audioTotal += audio;
        audioComparisons++;
      }
    }

    if (comparisons < minimum) continue;
    const score = videoTotal / comparisons;
    if (
      !best || score > best.video_match ||
      (score === best.video_match && comparisons > best.comparisons) ||
      (score === best.video_match && comparisons === best.comparisons && Math.abs(offset) < Math.abs(best.offset_s))
    ) {
      best = {
        offset_s: offset,
        video_match: score,
        audio_match: audioComparisons ? audioTotal / audioComparisons : 0,
        comparisons,
      };
    }
  }
  return best;
}
