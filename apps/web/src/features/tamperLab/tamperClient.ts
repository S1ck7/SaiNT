import { API_ROUTES } from "@hp/schema";
import { sanitizeUiError } from "../../components";
import type { CoreTamperAttack } from "./attacks";

export interface TamperRunResult {
  attack: CoreTamperAttack;
  mp4: Uint8Array;
  filename: string;
  affectedChunks: number[];
  elapsedMs: number;
  originalSizeBytes: number;
}

export interface RunTamperOptions {
  sourceFilename?: string;
  fetchFn?: typeof fetch;
}

/** Parse comma-separated chunk indices from `X-Tamper-Affected-Chunks`, e.g. `"2"` -> `[2]`. */
export function parseAffectedChunksHeader(headerValue: string | null): number[] {
  if (!headerValue) return [];
  return headerValue
    .split(",")
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((num) => Number.isFinite(num) && num >= 0);
}

/** Build a clear output filename such as `witness-clip-swap-audio.mp4`. */
export function buildAttackedFilename(sourceFilename: string, attack: CoreTamperAttack): string {
  const trimmed = sourceFilename.trim() || "recording.mp4";
  const base = trimmed.toLowerCase().endsWith(".mp4") ? trimmed.slice(0, -4) : trimmed;
  return `${base}-${attack}.mp4`;
}

/**
 * Send raw `.mp4` bytes to `POST /api/tamper/:attack` and return the mutated `.mp4`
 * plus affected chunk indexes reported by the API.
 */
export async function runTamperAttack(
  mp4Bytes: Uint8Array,
  attack: CoreTamperAttack,
  options: RunTamperOptions = {},
): Promise<TamperRunResult> {
  const { sourceFilename = "recording.mp4", fetchFn = fetch } = options;

  if (mp4Bytes.byteLength === 0) {
    throw new Error("Cannot tamper an empty MP4 buffer");
  }

  // Copy into a dedicated ArrayBuffer for clean Fetch BodyInit typing.
  const bodyBuffer = new ArrayBuffer(mp4Bytes.byteLength);
  new Uint8Array(bodyBuffer).set(mp4Bytes);

  const startedAt = performance.now();
  const response = await fetchFn(API_ROUTES.tamper(attack), {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
    },
    body: bodyBuffer,
  });

  if (!response.ok) {
    const fallback =
      response.status >= 500
        ? `Tamper service error (HTTP ${response.status}). Please retry.`
        : `Tamper request rejected (HTTP ${response.status}).`;

    let rawError: unknown = null;
    if (response.status < 500) {
      try {
        const contentType = response.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
          const payload = (await response.json()) as { error?: unknown };
          rawError = payload.error;
        }
      } catch {
        // Keep generic fallback on malformed error bodies.
      }
    }
    throw new Error(sanitizeUiError(rawError, fallback, response.status));
  }

  const attackedBuffer = await response.arrayBuffer();
  const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));
  const affectedChunks = parseAffectedChunksHeader(
    response.headers.get("x-tamper-affected-chunks"),
  );

  return {
    attack,
    mp4: new Uint8Array(attackedBuffer),
    filename: buildAttackedFilename(sourceFilename, attack),
    affectedChunks,
    elapsedMs,
    originalSizeBytes: mp4Bytes.byteLength,
  };
}
