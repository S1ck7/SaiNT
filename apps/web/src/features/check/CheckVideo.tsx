import { useEffect, useRef, useState, type DragEvent } from "react";
import { useLocation } from "react-router-dom";
import { verifyVideoBuffer } from "../verifier/verifyPipeline";
import { PlainPage } from "./PlainPage";
import {
  formatClock,
  validateVideoFile,
  verdictFromReport,
  type Verdict,
  type VerdictKind,
} from "./verdict";

/** location.state sent by /record ("Check this video"). */
export interface CheckHandoff {
  bytes: Uint8Array;
  filename: string;
}

type View =
  | { step: "empty" }
  | { step: "checking"; filename: string }
  | { step: "done"; filename: string; verdict: Verdict }
  | { step: "error"; filename: string; message: string };

const TONE: Record<VerdictKind, { card: string; badge: string }> = {
  verified: { card: "!border-[#1e7a34]/35 !bg-[#effaf2]", badge: "bg-[#1e7a34]" },
  reuploaded: { card: "!border-[#0071e3]/35 !bg-[#edf5ff]", badge: "bg-[#0071e3]" },
  edited: { card: "!border-[#c81e16]/35 !bg-[#fff0ef]", badge: "bg-[#c81e16]" },
  not_verified: { card: "!border-black/18 !bg-white", badge: "bg-[#52525b]" },
};

const DEFAULT_CHECK_ERROR = "We couldn't check this file. Make sure it's a video and try again.";

function VerdictIcon({ kind }: { kind: VerdictKind }) {
  if (kind === "verified") {
    return (
      <svg viewBox="0 0 20 20" fill="none" className="h-5 w-5" aria-hidden="true">
        <path
          d="M4.5 10.5l3.5 3.5L15.5 6.5"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === "reuploaded") {
    return (
      <svg viewBox="0 0 20 20" fill="none" className="h-5 w-5" aria-hidden="true">
        <path
          d="M15.5 10a5.5 5.5 0 1 1-1.6-3.9M15.5 4.5v3h-3"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === "edited") {
    return (
      <svg viewBox="0 0 20 20" fill="none" className="h-5 w-5" aria-hidden="true">
        <path d="M10 6v4.5M10 13.75v.25" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 20" fill="none" className="h-5 w-5" aria-hidden="true">
      <path
        d="M7.8 7.5a2.4 2.4 0 0 1 4.6.9c0 1.4-2.2 1.8-2.2 3.1M10.2 14.3v.2"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function VerdictCard({ verdict }: { verdict: Verdict }) {
  const tone = TONE[verdict.kind];
  const total = verdict.timeline.length ? verdict.timeline[verdict.timeline.length - 1]!.endMs : 0;
  const hasEdited = verdict.timeline.some((s) => !s.ok);
  const hasOriginal = verdict.timeline.some((s) => s.ok);
  const showBlockchainCheck =
    Boolean(verdict.publicRecordUrl) &&
    (verdict.kind === "verified" || verdict.kind === "reuploaded" || verdict.kind === "edited");

  return (
    <div
      className={`apple-sheet rounded-[24px] p-5 sm:p-7 ${tone.card}`}
      data-testid="verdict"
      data-kind={verdict.kind}
    >
      <div className="flex items-start gap-3.5 sm:gap-4">
        <span
          aria-hidden="true"
          className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white shadow-xs ${tone.badge}`}
        >
          <VerdictIcon kind={verdict.kind} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[19px] font-semibold leading-snug tracking-[-0.018em] text-[#111114] sm:text-[21px]">
            {verdict.title}
          </h2>
          {verdict.sentences.map((s) => (
            <p key={s} className="mt-1.5 text-[15px] leading-relaxed text-[#2d2d33]">
              {s}
            </p>
          ))}
        </div>
      </div>

      {total > 0 && (
        <div className="mt-6 rounded-[16px] border border-black/12 bg-white/90 p-3.5 sm:p-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-[#3f3f46]">
            <span>Timeline</span>
            <div className="flex items-center gap-3">
              {hasOriginal && (
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-[#1e7a34]" />
                  Original
                </span>
              )}
              {hasEdited && (
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-[#c81e16]" />
                  Edited
                </span>
              )}
            </div>
          </div>
          <div
            className="flex h-3.5 gap-0.5 overflow-hidden rounded-full bg-[#d6d9e0] p-0.5"
            role="img"
            aria-label="Which parts of the video are original"
          >
            {verdict.timeline.map((s) => (
              <div
                key={s.startMs}
                className={`h-full rounded-full ${s.ok ? "bg-[#1e7a34]" : "bg-[#c81e16]"}`}
                style={{ width: `${((s.endMs - s.startMs) / total) * 100}%` }}
                title={`${formatClock(s.startMs)}–${formatClock(s.endMs)}: ${s.ok ? "original" : "edited"}`}
              />
            ))}
          </div>
          <div className="mt-1.5 flex justify-between text-xs font-medium tabular-nums text-[#3f3f46]">
            <span>0:00</span>
            <span>{formatClock(total)}</span>
          </div>
        </div>
      )}

      {showBlockchainCheck && verdict.publicRecordUrl && (
        <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-black/10 pt-4">
          <a
            href={verdict.publicRecordUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="check-blockchain-btn"
            className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-full border border-black/15 bg-white px-5 py-2.5 text-[14px] font-semibold text-[#111114] shadow-xs transition hover:bg-[#f2f4f8]"
          >
            <span>Check on blockchain</span>
            <svg viewBox="0 0 16 16" fill="none" className="h-4 w-4 text-[#0071e3]" aria-hidden="true">
              <path
                d="M6.25 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.75M9.5 2.5h4v4M13.25 2.75L7.5 8.5"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </a>
          <span className="text-[13px] text-[#3f3f46]">Opens the public record in a new tab.</span>
        </div>
      )}
    </div>
  );
}

export function CheckVideo() {
  const location = useLocation();
  const [view, setView] = useState<View>({ step: "empty" });
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const runId = useRef(0);

  async function check(bytes: Uint8Array, filename: string) {
    const id = ++runId.current;
    setView({ step: "checking", filename });
    try {
      const report = await verifyVideoBuffer(bytes);
      if (id === runId.current) setView({ step: "done", filename, verdict: verdictFromReport(report) });
    } catch (e) {
      console.error("check failed", e); // details stay in the console (D-016 #3)
      if (id === runId.current) setView({ step: "error", filename, message: DEFAULT_CHECK_ERROR });
    }
  }

  async function checkFile(file: File | undefined) {
    if (!file) return;
    const validationError = validateVideoFile(file);
    if (validationError) {
      ++runId.current;
      setView({ step: "error", filename: file.name, message: validationError.message });
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      void check(bytes, file.name);
    } catch (e) {
      console.error("file read failed", e);
      setView({ step: "error", filename: file.name, message: DEFAULT_CHECK_ERROR });
    }
  }

  // Handoff from /record.
  useEffect(() => {
    const st = location.state as Partial<CheckHandoff> | null;
    if (st?.bytes instanceof Uint8Array) void check(st.bytes, st.filename ?? "recording.mp4");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void checkFile(e.dataTransfer.files[0]);
  };

  return (
    <PlainPage
      title="Check a video"
      intro="Find out if a video was recorded by a real person and whether anything was changed afterwards."
    >
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={`apple-sheet flex flex-col items-center rounded-[26px] p-4 transition-colors sm:p-5 ${
          dragging ? "!border-[#0071e3] !bg-[#edf5ff]" : ""
        }`}
      >
        <div
          className={`flex w-full flex-col items-center gap-3.5 rounded-[20px] border-2 border-dashed px-4 py-9 text-center transition-colors sm:px-6 sm:py-11 ${
            dragging ? "border-[#0071e3] bg-[#0071e3]/[0.06]" : "border-[#8e95a3] bg-[#f7f8fa]"
          }`}
        >
          <span
            aria-hidden="true"
            className={`flex h-12 w-12 items-center justify-center rounded-full border border-black/10 transition-colors ${
              dragging ? "bg-[#0071e3]/15 text-[#0071e3]" : "bg-[#e5e7ee] text-[#111114]"
            }`}
          >
            <svg viewBox="0 0 24 24" fill="none" className="h-6 w-6">
              <rect x="3.5" y="5.5" width="17" height="13" rx="3" stroke="currentColor" strokeWidth="1.8" />
              <path d="M10.2 9.4l4.6 2.6-4.6 2.6V9.4Z" fill="currentColor" />
            </svg>
          </span>

          <div className="space-y-1">
            <p className="text-[16px] font-semibold tracking-[-0.01em] text-[#111114]">Drop a video here</p>
            <p className="text-[13px] font-medium text-[#3f3f46]">MP4 or other video up to 100 MB</p>
          </div>

          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="mt-1 inline-flex min-h-[44px] items-center justify-center rounded-full bg-[#0071e3] px-6 py-2.5 text-[15px] font-semibold text-white transition hover:bg-[#0077ed] active:scale-[0.99]"
          >
            Choose a video
          </button>

          <input
            ref={inputRef}
            id="check-video-input"
            type="file"
            aria-label="Choose a video file"
            accept="video/mp4,video/*"
            className="hidden"
            onChange={(e) => {
              void checkFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />

          {view.step !== "empty" && (
            <div className="mt-1 inline-flex max-w-full items-center gap-2 rounded-full border border-black/12 bg-white px-3.5 py-1.5 text-[13px] font-medium text-[#111114]">
              <svg viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5 shrink-0 text-[#3f3f46]" aria-hidden="true">
                <rect x="2" y="3.5" width="12" height="9" rx="2" stroke="currentColor" strokeWidth="1.5" />
                <path d="M6.8 6.2l3.1 1.8-3.1 1.8V6.2Z" fill="currentColor" />
              </svg>
              <span className="break-all">{view.filename}</span>
            </div>
          )}
        </div>
      </div>

      <div aria-live="polite" aria-atomic="true">
        {view.step === "checking" && (
          <div
            className="apple-sheet flex items-center gap-3.5 rounded-[22px] p-5 text-[15px] font-semibold text-[#111114] sm:p-6"
            role="status"
          >
            <span
              aria-hidden="true"
              className="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-[#b8beca] border-t-[#0071e3]"
            />
            Checking the video…
          </div>
        )}
        {view.step === "done" && <VerdictCard verdict={view.verdict} />}
        {view.step === "error" && (
          <div
            data-testid="check-error"
            className="rounded-[20px] border border-[#b45309]/35 bg-[#fff6e5] p-5 text-sm font-medium text-[#7c3400] sm:p-6"
            role="alert"
          >
            {view.message}
          </div>
        )}
      </div>
    </PlainPage>
  );
}
