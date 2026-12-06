import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CheckStep, FACE_GUIDE_HINTS, FaceGuide, StepDots, TiltStep, type FaceGuideStatus } from "./index";

// #4 / T35: guided CAPTCHA visuals must never show cryptographic or backend terms.
const FORBIDDEN =
  /\b(sha|ed25519|ml-dsa|webauthn|jwt|token|ledger|hash|chain|nonce|session|uuid)\b|r\s*=|[0-9a-f]{16,}/i;

function render(el: ReturnType<typeof createElement>): { html: string; text: string } {
  const html = renderToStaticMarkup(el);
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return { html, text };
}

describe("Guided CAPTCHA visual components (T50 / D-028)", () => {
  it("renders CheckStep as one full-screen white loading view, advice only when asked, no confirmations (D-030)", () => {
    const checking = render(createElement(CheckStep, { withSound: true, lightAdvice: false, soundAdvice: false }));
    expect(checking.html).toContain('aria-live="polite"');
    expect(checking.html).toContain("bg-white");
    expect(checking.html).toContain("animate-spin");
    expect(checking.text).toContain("Checking your screen and sound");
    expect(checking.text).not.toMatch(/Turn your|looks good/);

    const both = render(createElement(CheckStep, { withSound: true, lightAdvice: true, soundAdvice: true, fullscreen: false }));
    expect(both.text).toContain("Turn your brightness up");
    expect(both.text).toContain("Turn your volume up");

    const soundOnly = render(createElement(CheckStep, { withSound: true, lightAdvice: false, soundAdvice: true, fullscreen: false }));
    expect(soundOnly.text).toContain("Turn your volume up");
    expect(soundOnly.text).not.toContain("Turn your brightness up");

    const noMic = render(createElement(CheckStep, { withSound: false, lightAdvice: true, soundAdvice: false, fullscreen: false }));
    expect(noMic.text).toContain("Checking your screen…");
    expect(noMic.text).not.toContain("sound");
    for (const r of [checking, both, soundOnly, noMic]) expect(r.text).not.toMatch(FORBIDDEN);
  });

  it("renders FaceGuide for every status with plain hint and oval transition", () => {
    const statuses: FaceGuideStatus[] = ["searching", "too-far", "too-close", "off-center", "ok"];
    for (const status of statuses) {
      const { html, text } = render(createElement(FaceGuide, { status }));
      expect(html).toContain('aria-live="polite"');
      expect(text).toContain(FACE_GUIDE_HINTS[status]);
      expect(text).not.toMatch(FORBIDDEN);
      if (status === "ok") {
        expect(html).toContain("#10b981");
      }
    }
  });

  it("renders TiltStep attempts 1 & 2 and passed state with countdown and phone tilt animation", () => {
    const first = render(createElement(TiltStep, { secondsLeft: 9, attempt: 1, passed: false }));
    expect(first.html).toContain('aria-live="polite"');
    expect(first.html).toContain("hp-phone-tilt");
    expect(first.text).toContain("Tilt your phone");
    expect(first.text).toContain("9s");
    expect(first.text).not.toMatch(FORBIDDEN);

    const retry = render(createElement(TiltStep, { secondsLeft: 6, attempt: 2, passed: false }));
    expect(retry.text).toContain("One more tilt");
    expect(retry.text).toContain("6s");
    expect(retry.text).not.toMatch(FORBIDDEN);

    const done = render(createElement(TiltStep, { secondsLeft: 4, attempt: 1, passed: true }));
    expect(done.html).not.toContain("hp-phone-tilt");
    expect(done.text).toContain("Tilt confirmed");
    expect(done.text).not.toMatch(FORBIDDEN);
  });

  it("renders StepDots with accessible step label and clamped bounds", () => {
    const mid = render(createElement(StepDots, { current: 3, total: 5 }));
    expect(mid.html).toContain('aria-label="Step 3 of 5"');
    expect(mid.html).toContain('aria-live="polite"');
    expect(mid.text).not.toMatch(FORBIDDEN);

    const clamped = render(createElement(StepDots, { current: 9, total: 4 }));
    expect(clamped.html).toContain('aria-label="Step 4 of 4"');
  });
});
