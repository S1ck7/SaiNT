import { createElement } from "react";
import { createRoot } from "react-dom/client";
import type { LivenessPreset } from "@hp/schema";
import type { FlashPaletteKey } from "@hp/liveness";
import { HumanCheck } from "./HumanCheck";
import type { CaptchaErrorKind } from "./captchaState";

export interface MountHumanCheckOptions {
  onVerified: (proof: string) => void;
  onExpired?: () => void;
  onError?: (kind: CaptchaErrorKind) => void;
  preset?: LivenessPreset;
  palette?: FlashPaletteKey;
}

export interface MountedHumanCheck {
  /** Resets the widget back to unchecked state. */
  reset: () => void;
  /** Unmounts the widget and frees its resources. */
  unmount: () => void;
}

/**
 * Vanilla JS drop-in helper to mount the HumanCheck CAPTCHA widget into any DOM element:
 *
 *   const widget = mountHumanCheck(document.getElementById("captcha")!, {
 *     onVerified(proof) { submitBtn.disabled = false; },
 *   });
 */
export function mountHumanCheck(
  el: HTMLElement,
  options: MountHumanCheckOptions,
): MountedHumanCheck {
  const root = createRoot(el);
  let resetSignal = 0;

  const render = () => {
    root.render(
      createElement(HumanCheck, {
        onVerified: options.onVerified,
        onExpired: options.onExpired,
        onError: options.onError,
        preset: options.preset,
        palette: options.palette,
        resetSignal,
      }),
    );
  };

  render();

  return {
    reset() {
      resetSignal += 1;
      render();
    },
    unmount() {
      root.unmount();
    },
  };
}
