/**
 * Sanitizes server or runtime error strings before rendering in the browser UI.
 * Prevents leaking raw 5xx messages, FFmpeg stderr, stack traces, SQLite errors, or host file paths.
 */

const SENSITIVE_ERROR_PATTERNS: readonly RegExp[] = [
  /-----BEGIN\s+[A-Z ]*PRIVATE KEY-----/i,
  /\b[A-Z0-9_]+_SECRET\b/,
  /\b(?:ffmpeg|ffprobe|sqlite(?:_[a-z0-9]+)?|sqlcipher|better-sqlite3|spawnSync|ENOENT|ECONNREFUSED|EACCES)\b/i,
  /[A-Za-z]:\\[^\s]+/,
  /(?:^|[\s("'])\/(?:Users|home|var|tmp|etc|opt|srv|root)\//,
  /node_modules[\\/]/i,
  /^\s*at\s+\S+\s*\(/m,
  /<(?:!doctype|html|head|body)\b/i,
  /(?:localhost|127\.0\.0\.1):\d{4,5}/i,
];

const MAX_UI_ERROR_LENGTH = 140;

export function sanitizeUiError(
  raw: unknown,
  fallback: string,
  httpStatus?: number,
): string {
  // Never expose raw server error bodies for 5xx responses.
  if (typeof httpStatus === "number" && httpStatus >= 500) {
    return fallback;
  }

  const text =
    typeof raw === "string"
      ? raw
      : raw instanceof Error
        ? raw.message
        : "";

  const trimmed = text.trim();
  if (!trimmed) return fallback;

  for (const pattern of SENSITIVE_ERROR_PATTERNS) {
    if (pattern.test(trimmed)) {
      return fallback;
    }
  }

  const singleLine = trimmed.replace(/\s+/g, " ");
  if (singleLine.length > MAX_UI_ERROR_LENGTH) {
    return `${singleLine.slice(0, MAX_UI_ERROR_LENGTH - 1)}…`;
  }
  return singleLine;
}
