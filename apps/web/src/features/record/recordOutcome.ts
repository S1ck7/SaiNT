import type { CaptureState } from "../capture/captureController";

export type RecordOutcome =
  | { kind: "saved"; title: string; message: string }
  | { kind: "no_person"; title: string; message: string }
  | { kind: "failed"; title: string; message: string };

/** Plain-language result of a recording (D-018 #3/#4). null while idle or recording. */
export function recordOutcome(state: Pick<CaptureState, "phase" | "result">): RecordOutcome | null {
  if (state.phase === "error") {
    return {
      kind: "failed",
      title: "Recording didn't finish",
      message: "Something went wrong while saving the video. Please try again.",
    };
  }
  if (state.phase !== "done" || !state.result) return null;
  if (state.result.manifest.liveness_summary.passed) {
    return {
      kind: "saved",
      title: "Saved",
      message: "Saved. This video carries hidden proof that a real person recorded it.",
    };
  }
  return {
    kind: "no_person",
    title: "Not confirmed",
    message: "We couldn't confirm a real person. Try better lighting and look at the screen.",
  };
}
