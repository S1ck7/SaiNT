/** Truncate a hex SHA-256 hash into the 2080 HUD signature format `9f4a…c21b`. */
export function truncateHash(hash: string | null | undefined, head = 4, tail = 4): string {
  if (!hash) return "————";
  const clean = hash.trim();
  if (clean.length <= head + tail + 1) return clean;
  return `${clean.slice(0, head)}…${clean.slice(-tail)}`;
}

/** Format milliseconds as `MM:SS`. */
export function formatTimestamp(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** Format a chunk time range as `00:04–00:06`. */
export function formatTimeRange(startMs: number, endMs: number): string {
  return `${formatTimestamp(startMs)}–${formatTimestamp(endMs)}`;
}

/** Format a 0-based chunk index as `#01`, `#02`, etc. */
export function formatBlockNumber(index: number): string {
  return `#${String(index + 1).padStart(2, "0")}`;
}
