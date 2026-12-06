export type CaptchaErrorKind = "failed" | "camera_blocked" | "no_camera" | "api_unreachable";

export type CaptchaWidgetState =
  | { readonly status: "idle" }
  | { readonly status: "open" }
  | { readonly status: "verifying" }
  | { readonly status: "verified"; readonly token: string; readonly expiresAtIso: string }
  | { readonly status: "error"; readonly errorKind: CaptchaErrorKind; readonly message: string };

export type CaptchaWidgetAction =
  | { readonly type: "OPEN" }
  | { readonly type: "SUBMITTING" }
  | { readonly type: "VERIFIED"; readonly token: string; readonly expiresAtIso: string }
  | { readonly type: "FAILED" }
  | { readonly type: "CAMERA_BLOCKED" }
  | { readonly type: "NO_CAMERA" }
  | { readonly type: "API_UNREACHABLE" }
  | { readonly type: "CANCEL" }
  | { readonly type: "EXPIRE" }
  | { readonly type: "RESET" };

export const CAPTCHA_ERROR_MESSAGES: Record<CaptchaErrorKind, string> = {
  // real phone denials had a tiny light signal (deltaD < 0.003): more screen light on the face fixes most.
  failed: "Couldn't verify, try again. Turn your screen brightness up and hold your face closer to the screen.",
  camera_blocked: "Camera blocked: allow camera access",
  no_camera: "No camera found on this device. Connect a camera and try again.",
  api_unreachable: "Can't reach the service right now. Check your connection and try again.",
};

export const INITIAL_CAPTCHA_STATE: CaptchaWidgetState = { status: "idle" };

export function classifyCameraError(err: unknown): CaptchaErrorKind {
  if (err && typeof err === "object") {
    const name = "name" in err && typeof err.name === "string" ? err.name : "";
    const msg = "message" in err && typeof err.message === "string" ? err.message.toLowerCase() : "";

    if (
      name === "CaptchaNetworkError" ||
      (name === "TypeError" &&
        (msg.includes("failed to fetch") ||
          msg.includes("network") ||
          msg.includes("load failed")))
    ) {
      return "api_unreachable";
    }

    if (
      name === "NotFoundError" ||
      name === "DevicesNotFoundError" ||
      msg.includes("no camera") ||
      msg.includes("requested device not found")
    ) {
      return "no_camera";
    }

    if (
      name === "NotAllowedError" ||
      name === "PermissionDeniedError" ||
      name === "NotReadableError" ||
      name === "TrackStartError" ||
      name === "SecurityError"
    ) {
      return "camera_blocked";
    }

    if (
      msg.includes("permission") ||
      msg.includes("denied") ||
      msg.includes("camera") ||
      msg.includes("getusermedia") ||
      msg.includes("not allowed")
    ) {
      return "camera_blocked";
    }
  }
  return "failed";
}

export function captchaReducer(
  state: CaptchaWidgetState,
  action: CaptchaWidgetAction,
): CaptchaWidgetState {
  switch (action.type) {
    case "OPEN":
      if (state.status === "verified" || state.status === "verifying") return state;
      return { status: "open" };
    case "SUBMITTING":
      if (state.status !== "open") return state;
      return { status: "verifying" };
    case "VERIFIED":
      return {
        status: "verified",
        token: action.token,
        expiresAtIso: action.expiresAtIso,
      };
    case "FAILED":
      return {
        status: "error",
        errorKind: "failed",
        message: CAPTCHA_ERROR_MESSAGES.failed,
      };
    case "CAMERA_BLOCKED":
      return {
        status: "error",
        errorKind: "camera_blocked",
        message: CAPTCHA_ERROR_MESSAGES.camera_blocked,
      };
    case "NO_CAMERA":
      return {
        status: "error",
        errorKind: "no_camera",
        message: CAPTCHA_ERROR_MESSAGES.no_camera,
      };
    case "API_UNREACHABLE":
      return {
        status: "error",
        errorKind: "api_unreachable",
        message: CAPTCHA_ERROR_MESSAGES.api_unreachable,
      };
    case "CANCEL":
      return state.status === "verified" ? state : { status: "idle" };
    case "EXPIRE":
      return state.status === "verified" ? { status: "idle" } : state;
    case "RESET":
      return { status: "idle" };
  }
}
