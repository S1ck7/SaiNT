/*
 * #3/#4: turn the forensic report (verifyPipeline) into ONE plain-language verdict.
 * Output must never contain hashes, hex, block numbers, scores, algorithm names or raw errors:
 * everything shown on /check comes from here and is covered by verdict.test.ts.
 */
import type { ChunkVerification, LedgerRecord } from "@hp/schema";
import type { FullVerificationReport } from "../verifier/verifyPipeline";

export type VerdictKind = "verified" | "edited" | "reuploaded" | "not_verified";

export const MAX_CHECK_FILE_BYTES = 100 * 1024 * 1024; // 100 MB phone-safe cap (T46)

export interface VideoFileValidationError {
  kind: "empty" | "too_large" | "not_video";
  message: string;
}

const NON_VIDEO_EXTENSIONS = new Set([
  "txt",
  "md",
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "json",
  "csv",
  "html",
  "htm",
  "xml",
  "zip",
  "tar",
  "gz",
  "rar",
  "7z",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "mp3",
  "wav",
  "ogg",
  "m4a",
  "aac",
  "flac",
]);

/** Fast pre-check before reading a dropped/picked file into browser RAM. */
export function validateVideoFile(
  file: Pick<File, "name" | "size" | "type">,
): VideoFileValidationError | null {
  if (file.size <= 0) {
    return {
      kind: "empty",
      message: "This file is empty. Please choose a video file.",
    };
  }
  if (file.size > MAX_CHECK_FILE_BYTES) {
    return {
      kind: "too_large",
      message: "This file is too large to check here (max 100 MB). Try a shorter video.",
    };
  }
  const mime = (file.type || "").toLowerCase().trim();
  if (mime && !mime.startsWith("video/") && mime !== "application/octet-stream") {
    return {
      kind: "not_video",
      message: "That doesn't look like a video file. Please choose an MP4 or other video.",
    };
  }
  if (!mime) {
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (ext && NON_VIDEO_EXTENSIONS.has(ext)) {
      return {
        kind: "not_video",
        message: "That doesn't look like a video file. Please choose an MP4 or other video.",
      };
    }
  }
  return null;
}

export interface TimelineSegment {
  startMs: number;
  endMs: number;
  ok: boolean;
}

const EXPLORER_TX_BASE: Record<number, string> = {
  1: "https://etherscan.io/tx/",
  11155111: "https://sepolia.etherscan.io/tx/",
  8453: "https://basescan.org/tx/",
  84532: "https://sepolia.basescan.org/tx/",
  10: "https://optimistic.etherscan.io/tx/",
  11155420: "https://sepolia-optimism.etherscan.io/tx/",
  42161: "https://arbiscan.io/tx/",
  421614: "https://sepolia.arbiscan.io/tx/",
  80002: "https://amoy.polygonscan.com/tx/",
};

/** Builds a public explorer URL when a D-019 anchor receipt exists on a known public network. */
export function explorerUrlForAnchor(anchor: LedgerRecord["anchor"] | undefined): string | null {
  if (!anchor || typeof anchor.tx_hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(anchor.tx_hash)) {
    return null;
  }
  const base = EXPLORER_TX_BASE[anchor.chain_id];
  return base ? `${base}${anchor.tx_hash}` : null;
}

export interface Verdict {
  kind: VerdictKind;
  title: string;
  sentences: string[];
  /** Green/red bar over the recording (only when the file still carries its proof). */
  timeline: TimelineSegment[];
  /** Public blockchain explorer link when D-019 anchoring is live for this recording. */
  publicRecordUrl?: string | null;
}

/** 4000 -> "0:04", 65000 -> "1:05". */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function formatRecordedAt(iso: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString(undefined, { dateStyle: "long", timeStyle: "short" });
}

/** Merge consecutive chunks with the same outcome into segments. */
export function timelineOf(chunks: readonly ChunkVerification[]): TimelineSegment[] {
  const sorted = [...chunks].sort((a, b) => a.start_ms - b.start_ms);
  const out: TimelineSegment[] = [];
  for (const c of sorted) {
    const ok = c.status === "valid";
    const last = out[out.length - 1];
    if (last && last.ok === ok && c.start_ms <= last.endMs) last.endMs = Math.max(last.endMs, c.end_ms);
    else out.push({ startMs: c.start_ms, endMs: c.end_ms, ok });
  }
  return out;
}

function joinRanges(ranges: string[]): string {
  if (ranges.length <= 1) return ranges[0] ?? "";
  return `${ranges.slice(0, -1).join(", ")} and ${ranges[ranges.length - 1]}`;
}

export function verdictFromReport(report: FullVerificationReport): Verdict {
  const v = report.verification;
  const recordedAt = formatRecordedAt(v.manifest?.captured_at_iso);
  const timeline = v.manifest ? timelineOf(v.chunks) : [];
  const publicRecordUrl = explorerUrlForAnchor(
    report.ledgerProof?.ledger.anchor ?? report.softLookupMatch?.ledger.anchor,
  );

  switch (v.tier) {
    case "verified_human_original":
      return {
        kind: "verified",
        title: "Verified: recorded by a real person, not edited",
        sentences: [
          recordedAt ? `Recorded on ${recordedAt}.` : "This video was recorded with a live person in front of the camera.",
          "Nothing in the picture or sound has been changed since it was recorded.",
        ],
        timeline,
        publicRecordUrl,
      };

    case "matched_source_reencoded": {
      const original = formatRecordedAt(report.softLookupMatch?.ledger.created_at_iso);
      const soundChanged = v.reasons.some((r) => /audio was altered/i.test(r));
      return {
        kind: "reuploaded",
        title: "Re-uploaded copy of a verified original",
        sentences: [
          original
            ? `This is a re-saved copy (for example from a social app) of a video a real person recorded on ${original}.`
            : "This is a re-saved copy (for example from a social app) of a video a real person recorded.",
          soundChanged
            ? "The picture matches the original, but the sound has been changed."
            : "The picture and sound match the original.",
        ],
        timeline: [],
        publicRecordUrl,
      };
    }

    case "tampered": {
      const bad = timeline.filter((s) => !s.ok);
      if (bad.length > 0) {
        const first = bad[0]!;
        const title =
          bad.length === 1
            ? `Edited between ${formatClock(first.startMs)} and ${formatClock(first.endMs)}`
            : `Edited in ${bad.length} places`;
        const ranges = bad.map((s) => `${formatClock(s.startMs)}–${formatClock(s.endMs)}`);
        return {
          kind: "edited",
          title,
          sentences: [
            bad.length === 1
              ? "This part no longer matches what was recorded. The rest of the video is original."
              : `These parts no longer match what was recorded: ${joinRanges(ranges)}. The rest is original.`,
            ...(recordedAt ? [`The original was recorded on ${recordedAt}.`] : []),
          ],
          timeline,
          publicRecordUrl,
        };
      }
      return {
        kind: "edited",
        title: "Edited after recording",
        sentences: ["The video's hidden proof no longer matches it, so it was changed after it was recorded."],
        timeline,
        publicRecordUrl,
      };
    }

    case "failed_liveness":
      return {
        kind: "not_verified",
        title: "Not verified",
        sentences: [
          "We couldn't confirm that a real person was in front of the camera when this was recorded.",
          "It may have been filmed from a screen or a photo.",
        ],
        timeline: [],
      };

    case "unverified":
    default:
      return {
        kind: "not_verified",
        title: "Not verified",
        sentences: [
          report.mp4Info.parseError && report.mp4Info.boxCount === 0
            ? "We couldn't read this file as a video."
            : "This video carries no proof of who recorded it, and we found no verified original it was copied from.",
        ],
        timeline: [],
      };
  }
}
