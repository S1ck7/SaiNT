import { describe, expect, it } from "vitest";
import { computeCoverCrop, computeEncodeGeometry } from "../capture/media/recorder";

describe("T73 upright phone video geometry & cover crop", () => {
  it("detects portrait from <video> even when phone track reports raw landscape 1280x720", () => {
    const g = computeEncodeGeometry({
      trackWidth: 1280,
      trackHeight: 720,
      videoWidth: 720,
      videoHeight: 1280,
      screenPortrait: true,
    });
    expect(g.portrait).toBe(true);
    expect(g.useUprightCanvas).toBe(true);
    expect(g.width).toBe(720);
    expect(g.height).toBe(1280);
    expect(Math.ceil(g.width / 16) * Math.ceil(g.height / 16)).toBeLessThanOrEqual(3600);
  });

  it("scales 1080x1920 portrait uniformly inside H.264 L3.1 macroblock cap without distortion", () => {
    const g = computeEncodeGeometry({
      trackWidth: 1920,
      trackHeight: 1080,
      videoWidth: 1080,
      videoHeight: 1920,
      screenPortrait: true,
    });
    expect(g.portrait).toBe(true);
    expect(g.useUprightCanvas).toBe(true);
    expect(g.width % 2).toBe(0);
    expect(g.height % 2).toBe(0);
    expect(Math.ceil(g.width / 16) * Math.ceil(g.height / 16)).toBeLessThanOrEqual(3600);
    expect(Math.abs(g.width / g.height - 1080 / 1920)).toBeLessThan(0.01);
  });

  it("crops landscape video to 3:4 portrait cleanly when mobile screen is portrait", () => {
    const g = computeEncodeGeometry({
      trackWidth: 1280,
      trackHeight: 720,
      videoWidth: 1280,
      videoHeight: 720,
      screenPortrait: true,
    });
    expect(g.portrait).toBe(true);
    expect(g.useUprightCanvas).toBe(true);
    expect(g.width).toBe(540);
    expect(g.height).toBe(720);

    const crop = computeCoverCrop(1280, 720, g.width, g.height);
    expect(crop.sy).toBe(0);
    expect(crop.sh).toBe(720);
    expect(crop.sw).toBeCloseTo(540, 2);
    expect(crop.sx).toBeCloseTo((1280 - 540) / 2, 2);
    expect(crop.sw / crop.sh).toBeCloseTo(g.width / g.height, 4);
  });

  it("keeps fast-path landscape encoding on desktop webcams", () => {
    const g = computeEncodeGeometry({
      trackWidth: 1280,
      trackHeight: 720,
      videoWidth: 1280,
      videoHeight: 720,
      screenPortrait: false,
    });
    expect(g.portrait).toBe(false);
    expect(g.useUprightCanvas).toBe(false);
    expect(g.width).toBe(1280);
    expect(g.height).toBe(720);
  });

  it("uses upright canvas when track and <video> dimensions differ even in landscape", () => {
    const g = computeEncodeGeometry({
      trackWidth: 720,
      trackHeight: 1280,
      videoWidth: 1280,
      videoHeight: 720,
      screenPortrait: false,
    });
    expect(g.portrait).toBe(false);
    expect(g.useUprightCanvas).toBe(true);
    expect(g.width).toBe(1280);
    expect(g.height).toBe(720);
  });
});
