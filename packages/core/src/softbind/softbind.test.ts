import { expect, test } from "vitest";
import { computeAudioPeakHash, computePcmAudioHash, AUDIO_FFT_SIZE } from "./audioHash";
import { computeDHash, hammingDistance } from "./dhash";
import { findBestAlignedSequence } from "./matcher";

test("encodes row gradients as dHash and compares all 64 bits", () => {
  const horizontal = Array.from({ length: 72 }, (_, index) => 8 - index % 9);
  expect(computeDHash(horizontal)).toBe("ffffffffffffffff");
  expect(computeDHash(horizontal.map((value) => 8 - value))).toBe("0000000000000000");
  expect(hammingDistance("f000000000000001", "0000000000000000")).toBe(5);
});

test("aligns a trimmed clip, retaining missing seconds and scoring audio separately", () => {
  const frames = ["01a5b789d3ee1122", "67432100ffedcba9", "20cf5523a971864e",
    "e38e7146529d8c50", "a6860f00bfe395c7", "888feb1e782aa0b4"];
  const audio = Array.from({ length: frames.length }, () => "ffffffffffffffff");
  const source = { frame_dhashes: frames, face_dhashes: [], audio_fingerprints: audio };
  const query = { frame_dhashes: frames.slice(2), face_dhashes: [], audio_fingerprints: audio.slice(2) };
  query.frame_dhashes[1] = "";
  query.audio_fingerprints[0] = "0000000000000000";
  expect(findBestAlignedSequence(query, source)).toEqual({
    offset_s: 2, video_match: 1, audio_match: 2 / 3, comparisons: 3,
  });
  expect(findBestAlignedSequence({ ...query, frame_dhashes: [frames[2]] }, source)).toBeUndefined();
});

test("ignores silence and compares spectral shape independently of volume", () => {
  const silence = new Float32Array(AUDIO_FFT_SIZE);
  expect(computePcmAudioHash(silence, 0)).toBe("");
  const bins = Float32Array.from({ length: AUDIO_FFT_SIZE / 2 }, (_, index) => -30 - index % 17);
  expect(computeAudioPeakHash(bins)).toBe(computeAudioPeakHash(bins.map((value) => value - 10)));
  const tone = Float32Array.from(silence, (_, index) => Math.sin(index / 3));
  expect(computePcmAudioHash(tone, 0)).toMatch(/^[a-f0-9]{16}$/);
});
