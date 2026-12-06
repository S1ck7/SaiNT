import { describe, expect, it } from "vitest";
import type { CheekFrameResult } from "./cheekTracker";
import {
  FACE_MAX_DX,
  FACE_MAX_DY,
  FACE_MAX_FILL,
  FACE_MAX_WIDTH,
  FACE_MAX_YAW,
  FACE_MIN_FILL,
  FACE_MIN_WIDTH,
  LIGHT_MIN_FACE_Y,
  OVAL_CX,
  OVAL_CY,
  OVAL_W,
  TEST_TONE_HZ,
  assessFacePosition,
  assessLight,
  computeFullscreenOval,
  detectTestTone,
  faceLightLevel,
  meanLuma,
  synthesizeTestTone,
} from "./guide";

const rgb = (y: number, count = 100) => ({ r: y, g: y, b: y, y, count });

/** Cheek polygons as two squares; `w` = total width, centred on (cx, cy). */
function frame(opts: { w?: number; cx?: number; cy?: number; y?: number; face?: boolean } = {}): CheekFrameResult {
  const { w = 0.25, cx = 0.5, cy = 0.52, y = 120, face = true } = opts;
  const half = w / 2;
  const sq = (x0: number, x1: number) => [
    { x: x0, y: cy - 0.05 },
    { x: x1, y: cy - 0.05 },
    { x: x1, y: cy + 0.05 },
    { x: x0, y: cy + 0.05 },
  ];
  return {
    faceDetected: face,
    leftPolyNorm: face ? sq(cx - half, cx - half / 2) : null,
    rightPolyNorm: face ? sq(cx + half / 2, cx + half) : null,
    noseLineNorm: null,
    leftRgb: face ? rgb(y) : null,
    rightRgb: face ? rgb(y) : null,
    foreheadRgb: face ? rgb(y, 50) : null,
    cL: 0,
    cR: 0,
    d: 0,
  };
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5) * 2;
}

describe("light (D-028 step 1)", () => {
  it("face lit enough -> ok, dark face -> dark, no face -> dark", () => {
    expect(assessLight(faceLightLevel(frame({ y: 120 })))).toBe("ok");
    expect(assessLight(faceLightLevel(frame({ y: LIGHT_MIN_FACE_Y - 1 })))).toBe("dark");
    expect(faceLightLevel(frame({ face: false }))).toBeNull();
    expect(assessLight(null)).toBe("dark");
  });

  it("T62: a normally lit webcam face (skin ~50-70) passes; a really dark room (screen-lit face ~20-35) still doesn't", () => {
    for (const y of [50, 60, 70]) expect(assessLight(faceLightLevel(frame({ y })))).toBe("ok");
    for (const y of [20, 35]) expect(assessLight(faceLightLevel(frame({ y })))).toBe("dark");
  });

  it("weights cheeks + forehead by pixel count", () => {
    const f = { ...frame(), leftRgb: rgb(100, 100), rightRgb: rgb(100, 100), foreheadRgb: rgb(40, 200) };
    expect(faceLightLevel(f)).toBeCloseTo(70, 5);
  });

  it("meanLuma of RGBA pixels (frame-centre fallback when there is no face yet)", () => {
    expect(meanLuma(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]))).toBeCloseTo(127.5, 1);
    expect(meanLuma([])).toBeNull();
  });
});

describe("face guide (D-028 step 3)", () => {
  it("ok when centred at a good distance", () => {
    expect(assessFacePosition(frame()).status).toBe("ok");
  });
  it("too far / too close by face width", () => {
    expect(assessFacePosition(frame({ w: FACE_MIN_WIDTH - 0.02 })).status).toBe("too-far");
    expect(assessFacePosition(frame({ w: FACE_MAX_WIDTH + 0.05 })).status).toBe("too-close");
  });
  it("off-centre horizontally or vertically", () => {
    expect(assessFacePosition(frame({ cx: 0.75 })).status).toBe("off-center");
    expect(assessFacePosition(frame({ cy: 0.9 })).status).toBe("off-center");
  });
  it("no face -> searching", () => {
    expect(assessFacePosition(frame({ face: false })).status).toBe("searching");
    expect(assessFacePosition(null).status).toBe("searching");
  });
});

describe("face guide with the face outline: checked against the oval on the cropped preview", () => {
  /** Face `w` wide (camera-frame units), centred on (cx, cy), nose shifted by `yaw` of the width. */
  const outlined = (o: { w?: number; cx?: number; cy?: number; yaw?: number } = {}): CheekFrameResult => {
    const { w = OVAL_W, cx = OVAL_CX, cy = OVAL_CY, yaw = 0 } = o;
    return {
      ...frame(),
      faceOutlineNorm: {
        sideA: { x: cx + w / 2, y: cy },
        sideB: { x: cx - w / 2, y: cy },
        top: { x: cx, y: cy - 0.2 },
        chin: { x: cx, y: cy + 0.2 },
        nose: { x: cx + yaw * w, y: cy },
      },
    };
  };
  it("ok when the face fills the oval, centred and facing the screen", () => {
    expect(assessFacePosition(outlined()).status).toBe("ok");
  });
  it("too far / too close by fill of the oval", () => {
    expect(assessFacePosition(outlined({ w: OVAL_W * (FACE_MIN_FILL - 0.05) })).status).toBe("too-far");
    expect(assessFacePosition(outlined({ w: OVAL_W * (FACE_MAX_FILL + 0.05) })).status).toBe("too-close");
  });
  it("strict centre and head turn", () => {
    expect(assessFacePosition(outlined({ cx: OVAL_CX + FACE_MAX_DX + 0.01 })).status).toBe("off-center");
    expect(assessFacePosition(outlined({ cy: OVAL_CY + FACE_MAX_DY + 0.01 })).status).toBe("off-center");
    expect(assessFacePosition(outlined({ yaw: FACE_MAX_YAW + 0.03 })).status).toBe("off-center");
  });
  it("maps through the preview crop: wide laptop frame makes the face look bigger and further off-centre", () => {
    // 16:9 frame: sides are cropped, so a face 0.92 of the oval in the frame shows 4/3 bigger on screen (still inside the fill range).
    const f = outlined({ w: OVAL_W * 0.92 });
    expect(assessFacePosition(f, 4 / 3).status).toBe("ok");
    expect(assessFacePosition(f, 16 / 9).status).toBe("ok");
    expect(assessFacePosition(f, 16 / 9).width).toBeCloseTo(OVAL_W * 0.92 * (16 / 9) / (4 / 3), 6);
    expect(assessFacePosition(outlined({ w: OVAL_W * 0.92, cx: OVAL_CX + 0.05 }), 4 / 3).status).toBe("ok");
    expect(assessFacePosition(outlined({ w: OVAL_W * 0.92, cx: OVAL_CX + 0.05 }), 16 / 9).status).toBe("off-center");
    // Portrait phone frame: top/bottom cropped, a face low in the frame sits even lower on screen.
    expect(assessFacePosition(outlined({ cy: OVAL_CY + 0.07 }), 4 / 3).status).toBe("ok");
    expect(assessFacePosition(outlined({ cy: OVAL_CY + 0.07 }), 3 / 4).status).toBe("off-center");
  });

  it("maps full-screen viewports (desktop & mobile) against the responsive oval", () => {
    const desktopOval = computeFullscreenOval(1440, 900);
    expect(desktopOval.w).toBeCloseTo((900 * 0.4) / 1440, 4);
    expect(desktopOval.cx).toBe(0.5);
    const desktopPreview = { previewAspect: 1440 / 900, oval: desktopOval };
    // 16:9 webcam on 16:10 full-screen: sx = (16/9) / 1.6 = 1.1111
    const camFaceW = desktopOval.w / ((16 / 9) / (1440 / 900));
    expect(assessFacePosition(outlined({ w: camFaceW, cx: 0.5, cy: desktopOval.cy }), 16 / 9, desktopPreview).status).toBe("ok");
    expect(assessFacePosition(outlined({ w: camFaceW * 0.7, cx: 0.5, cy: desktopOval.cy }), 16 / 9, desktopPreview).status).toBe("too-far");

    const phoneOval = computeFullscreenOval(390, 844);
    expect(phoneOval.w).toBeCloseTo(0.62, 4);
    const phonePreview = { previewAspect: 390 / 844, oval: phoneOval };
    // 3:4 portrait selfie camera on 390x844 phone: sx = 0.75 / (390/844)
    const phoneCamW = phoneOval.w / (0.75 / (390 / 844));
    expect(assessFacePosition(outlined({ w: phoneCamW, cx: 0.5, cy: phoneOval.cy }), 3 / 4, phonePreview).status).toBe("ok");
  });
});

describe("test tone (D-028 step 2)", () => {
  const sr = 48_000;
  /** 1.2 s of mic: noise, plus the tone (scaled by `level`) from 300 ms, optionally at another freq. */
  function mic(level: number, opts: { freq?: number; noise?: number; seed?: number } = {}) {
    const rand = rng(opts.seed ?? 1);
    const out = new Float32Array(Math.round(1.2 * sr));
    for (let i = 0; i < out.length; i++) out[i] = (opts.noise ?? 0.003) * rand();
    if (level > 0) {
      const tone = synthesizeTestTone(sr, level, opts.freq ?? TEST_TONE_HZ);
      const at = Math.round(0.3 * sr);
      for (let i = 0; i < tone.length; i++) out[at + i]! += tone[i]!;
    }
    return out;
  }

  it("hears a quiet tone (speaker at low volume) over room noise", () => {
    expect(detectTestTone(mic(0.01), sr).heard).toBe(true);
  });
  it("silence / noise only -> not heard (5 seeds)", () => {
    for (const seed of [1, 2, 3, 4, 5]) expect(detectTestTone(mic(0, { seed }), sr).heard).toBe(false);
  });
  it("loud broadband noise is not a tone", () => {
    expect(detectTestTone(mic(0, { noise: 0.3 }), sr).heard).toBe(false);
  });
  it("a different tone (e.g. another app's beep at 1 kHz) is not heard", () => {
    expect(detectTestTone(mic(0.05, { freq: 1000 }), sr).heard).toBe(false);
  });
  it("volume too low (tone below the mic floor) -> not heard", () => {
    expect(detectTestTone(mic(0.0005, { noise: 0.00005 }), sr).heard).toBe(false);
  });
});
