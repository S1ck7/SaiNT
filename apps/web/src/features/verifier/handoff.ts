/**
 * In-memory media handoff between /capture, /tamper-lab, and /verify.
 * Supports both imperative handoff (setPendingVerifierMedia) and React Router location.state.
 */

export interface MediaHandoffPayload {
  bytes?: Uint8Array;
  blob?: Blob;
  file?: File;
  filename: string;
  sourceLabel?: string;
}

export interface NormalizedMediaInput {
  bytes: Uint8Array;
  filename: string;
  sourceLabel?: string;
}

let pendingVerifierMedia: MediaHandoffPayload | null = null;
let lastSharedMedia: NormalizedMediaInput | null = null;

/** Stage a recording or tampered clip to be auto-loaded when navigating to /verify. */
export function setPendingVerifierMedia(payload: MediaHandoffPayload): void {
  pendingVerifierMedia = payload;
}

/** Read and clear any staged media intended for /verify. */
export function consumePendingVerifierMedia(): MediaHandoffPayload | null {
  const payload = pendingVerifierMedia;
  pendingVerifierMedia = null;
  return payload;
}

/** Remember the most recently loaded/captured clip so /tamper-lab can reuse it. */
export function setLastSharedMedia(media: NormalizedMediaInput): void {
  lastSharedMedia = media;
}

export function getLastSharedMedia(): NormalizedMediaInput | null {
  return lastSharedMedia;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Extract a media handoff payload from React Router's location.state if present. */
export function extractRouterHandoff(state: unknown): MediaHandoffPayload | null {
  if (!isRecord(state)) return null;

  const filename =
    typeof state.filename === "string" && state.filename.trim().length > 0
      ? state.filename
      : typeof state.fileName === "string" && state.fileName.trim().length > 0
        ? state.fileName
        : typeof state.name === "string" && state.name.trim().length > 0
          ? state.name
          : state.file instanceof File
            ? state.file.name
            : "recording.mp4";

  const sourceLabel =
    typeof state.sourceLabel === "string"
      ? state.sourceLabel
      : typeof state.source === "string"
        ? state.source
        : undefined;

  if (state.bytes instanceof Uint8Array) {
    return { bytes: state.bytes, filename, sourceLabel };
  }
  if (state.mp4 instanceof Uint8Array) {
    return { bytes: state.mp4, filename, sourceLabel };
  }
  if (state.file instanceof File) {
    return { file: state.file, filename: state.file.name || filename, sourceLabel };
  }
  if (state.blob instanceof Blob) {
    return { blob: state.blob, filename, sourceLabel };
  }
  if (state.mp4 instanceof Blob) {
    return { blob: state.mp4, filename, sourceLabel };
  }
  return null;
}

/** Normalize a File, Blob, or Uint8Array handoff payload into raw bytes. */
export async function normalizeMediaInput(
  payload: MediaHandoffPayload,
): Promise<NormalizedMediaInput> {
  if (payload.bytes) {
    return {
      bytes: payload.bytes,
      filename: payload.filename,
      sourceLabel: payload.sourceLabel,
    };
  }
  const sourceBlob = payload.file ?? payload.blob;
  if (!sourceBlob) {
    throw new Error("Media handoff payload contains no bytes, File, or Blob");
  }
  const buffer = await sourceBlob.arrayBuffer();
  return {
    bytes: new Uint8Array(buffer),
    filename: payload.filename,
    sourceLabel: payload.sourceLabel,
  };
}
