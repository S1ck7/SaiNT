/*
 * In-memory hand-off of the last signed recording: Capture -> Verifier / Tamper Lab.
 * Nothing is persisted; a page reload clears it.
 *
 *   import { getLastRecording, subscribeLastRecording } from "../capture/lastRecording";
 *   const rec = getLastRecording(); // { bytes, fileName, sessionId, createdAtIso } | null
 */
export interface LastRecording {
  bytes: Uint8Array; // full .mp4 incl. the proof uuid box
  fileName: string;
  sessionId: string;
  createdAtIso: string;
}

let current: LastRecording | null = null;
const listeners = new Set<(rec: LastRecording | null) => void>();

export function setLastRecording(rec: LastRecording | null): void {
  current = rec;
  for (const l of listeners) l(rec);
}

export function getLastRecording(): LastRecording | null {
  return current;
}

export function subscribeLastRecording(listener: (rec: LastRecording | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
