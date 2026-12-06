import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { HudButton } from "../../components";

export interface DropZoneProps {
  onFileSelected: (file: File) => void;
  compact?: boolean;
  disabled?: boolean;
  currentFilename?: string | null;
}

export function DropZone({
  onFileSelected,
  compact = false,
  disabled = false,
  currentFilename = null,
}: DropZoneProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const handleFile = (file: File | undefined) => {
    if (!file || disabled) return;
    onFileSelected(file);
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!disabled) setDragging(true);
  };

  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    handleFile(file);
  };

  const onInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    handleFile(file);
    e.target.value = "";
  };

  const openPicker = () => {
    if (!disabled) inputRef.current?.click();
  };

  if (compact) {
    return (
      <div
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className={[
          "flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-2.5 transition-colors",
          dragging
            ? "border-cyan-300 bg-cyan-500/15"
            : "border-slate-700/80 bg-slate-950/60 hover:border-cyan-400/50",
        ].join(" ")}
      >
        <input
          ref={inputRef}
          type="file"
          accept="video/mp4,.mp4"
          onChange={onInputChange}
          className="hidden"
          aria-label="Upload MP4 file to verify"
        />
        <div className="flex min-w-0 items-center gap-2.5 font-mono text-xs text-slate-300">
          <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.85)]" />
          <span className="truncate">
            {dragging
              ? "RELEASE .MP4 TO VERIFY"
              : currentFilename
                ? `INSPECTING: ${currentFilename} — drop another .mp4 anywhere here to replace`
                : "DROP A SIGNED .MP4 TO VERIFY"}
          </span>
        </div>
        <HudButton variant="ghost" size="sm" onClick={openPicker} disabled={disabled}>
          LOAD ANOTHER .MP4
        </HudButton>
      </div>
    );
  }

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={openPicker}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openPicker();
        }
      }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      aria-label="Drop an MP4 file or click to select from disk"
      className={[
        "hud-corner group relative flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-8 py-14 text-center transition-all duration-150",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-400",
        dragging
          ? "border-cyan-300 bg-cyan-500/15 shadow-[0_0_40px_rgba(34,211,238,0.2)]"
          : "border-cyan-400/35 bg-slate-950/75 hover:border-cyan-300/70 hover:bg-slate-900/70",
      ].join(" ")}
    >
      <input
        ref={inputRef}
        type="file"
        accept="video/mp4,.mp4"
        onChange={onInputChange}
        className="hidden"
      />

      <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-xl border border-cyan-400/40 bg-cyan-500/10 text-cyan-300 shadow-[0_0_24px_rgba(34,211,238,0.16)] transition-transform duration-150 group-hover:scale-105">
        <svg className="h-8 w-8" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 16V4M12 4L7 9M12 4L17 9"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M4 16V18.5C4 19.6 4.9 20.5 6 20.5H18C19.1 20.5 20 19.6 20 18.5V16"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      </div>

      <p className="font-mono text-xs uppercase tracking-[0.18em] text-cyan-300">
        {dragging ? "DROP TO INITIATE FORENSIC SCAN" : "FORENSIC INPUT // ISO-BMFF (.MP4)"}
      </p>
      <h2 className="mt-2 text-2xl font-bold tracking-tight text-white">
        Drop a signed <span className="text-cyan-300">.mp4</span> to verify
      </h2>
      <p className="mt-2 max-w-lg text-sm text-slate-400">
        Extracts the embedded EOF <code className="font-mono text-slate-200">uuid</code> manifest,
        replays every 2-second <code className="font-mono text-slate-200">moof+mdat</code> SHA-256
        hash chain, validates the Ed25519 signature, and cross-checks the public ledger.
      </p>

      <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
        <HudButton
          variant="primary"
          size="md"
          onClick={(e) => {
            e.stopPropagation();
            openPicker();
          }}
        >
          SELECT .MP4 FILE
        </HudButton>
      </div>
    </div>
  );
}
