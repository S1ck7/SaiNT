import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  BlockCard,
  BlockTimelineBar,
  HudButton,
  HudPanel,
  TrustTierBadge,
  type TimelineBlock,
} from "../../components";
import { BlockInspector } from "./BlockInspector";
import { DropZone } from "./DropZone";
import { LivenessChart } from "./LivenessChart";
import { PulsePanel } from "./PulsePanel";
import {
  consumePendingVerifierMedia,
  extractRouterHandoff,
  getLastSharedMedia,
  normalizeMediaInput,
  setLastSharedMedia,
  type NormalizedMediaInput,
} from "./handoff";
import { TrustReceiptPanel } from "./TrustReceiptPanel";
import { verifyVideoBuffer, type FullVerificationReport } from "./verifyPipeline";

export function VerifierWorkspace() {
  const location = useLocation();
  const navigate = useNavigate();
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [media, setMedia] = useState<NormalizedMediaInput | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [report, setReport] = useState<FullVerificationReport | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offlineOnly, setOfflineOnly] = useState(false);
  const [selectedBlockIndex, setSelectedBlockIndex] = useState<number | null>(null);
  const [activeTimeMs, setActiveTimeMs] = useState<number>(0);

  const runVerification = useCallback(
    async (input: NormalizedMediaInput, useOffline: boolean) => {
      setVerifying(true);
      setError(null);
      setMedia(input);
      setLastSharedMedia(input);
      setActiveTimeMs(0);

      try {
        const nextReport = await verifyVideoBuffer(input.bytes, { offlineOnly: useOffline });
        setReport(nextReport);
        const firstProblem = nextReport.verification.chunks.find((c) => c.status !== "valid");
        if (firstProblem) {
          setSelectedBlockIndex(firstProblem.index);
        } else if (nextReport.verification.chunks.length > 0) {
          setSelectedBlockIndex(nextReport.verification.chunks[0]!.index);
        } else {
          setSelectedBlockIndex(null);
        }
      } catch (err) {
        setReport(null);
        setSelectedBlockIndex(null);
        setError(err instanceof Error ? err.message : "Unable to verify this file");
      } finally {
        setVerifying(false);
      }
    },
    [],
  );

  // Manage object URL lifecycle for the loaded MP4 video player.
  useEffect(() => {
    if (!media) {
      setVideoUrl(null);
      return;
    }
    const copy = new Uint8Array(media.bytes.byteLength);
    copy.set(media.bytes);
    const blob = new Blob([copy.buffer], { type: "video/mp4" });
    const url = URL.createObjectURL(blob);
    setVideoUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [media]);

  // Auto-load any in-memory media handed off from /capture or /tamper-lab.
  useEffect(() => {
    let cancelled = false;
    const payload = consumePendingVerifierMedia() ?? extractRouterHandoff(location.state);
    if (!payload) return;

    void (async () => {
      try {
        const normalized = await normalizeMediaInput(payload);
        if (!cancelled) {
          await runVerification(normalized, offlineOnly);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load handed-off video");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // Run on navigation into /verify (location.key changes per navigation).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);

  const handleFileSelected = useCallback(
    async (file: File) => {
      const normalized = await normalizeMediaInput({
        file,
        filename: file.name,
        sourceLabel: "Uploaded from disk",
      });
      await runVerification(normalized, offlineOnly);
    },
    [offlineOnly, runVerification],
  );

  const handleToggleOffline = useCallback(async () => {
    const nextOffline = !offlineOnly;
    setOfflineOnly(nextOffline);
    if (media) {
      await runVerification(media, nextOffline);
    }
  }, [media, offlineOnly, runVerification]);

  const handleSeek = useCallback((startMs: number) => {
    const el = videoRef.current;
    const sec = Math.max(0, startMs / 1000);
    setActiveTimeMs(startMs);
    if (el) {
      el.currentTime = sec;
    }
  }, []);

  const handleSelectBlock = useCallback(
    (block: TimelineBlock) => {
      setSelectedBlockIndex(block.index);
      handleSeek(block.start_ms);
    },
    [handleSeek],
  );

  const handleSendToTamperLab = useCallback(() => {
    if (!media) return;
    setLastSharedMedia(media);
    navigate("/dev/tamper", {
      state: {
        bytes: media.bytes,
        filename: media.filename,
        sourceLabel: "Sent from Verifier",
      },
    });
  }, [media, navigate]);

  const lastShared = useMemo(() => (media ? null : getLastSharedMedia()), [media]);

  const selectedChunk = useMemo(() => {
    if (!report || selectedBlockIndex === null) return null;
    return report.verification.chunks.find((c) => c.index === selectedBlockIndex) ?? null;
  }, [report, selectedBlockIndex]);

  const selectedManifestChunk = useMemo(() => {
    if (!report?.verification.manifest || selectedBlockIndex === null) return null;
    return report.verification.manifest.chunks[selectedBlockIndex] ?? null;
  }, [report, selectedBlockIndex]);

  return (
    <div className="space-y-6">
      {/* Page heading */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800/80 pb-5">
        <div>
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-cyan-300">
            02 // FORENSIC VERIFIER
          </p>
          <h1 className="mt-1 text-3xl font-bold tracking-tight text-white">
            Proof-of-Humanity Inspector
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-slate-400">
            Drop any <code className="font-mono text-slate-200">.mp4</code> to extract its embedded{" "}
            <code className="font-mono text-slate-200">uuid</code> manifest, replay every 2-second
            SHA-256 block hash, verify Ed25519 + ledger continuity, and inspect 3D liveness.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <HudButton
            variant={offlineOnly ? "amber" : "ghost"}
            size="sm"
            onClick={() => void handleToggleOffline()}
            disabled={verifying}
            title="Skip GET /api/proof/:id lookup and verify purely offline"
          >
            {offlineOnly ? "OFFLINE MODE: ON" : "LEDGER CHECK: AUTO"}
          </HudButton>
          {media && (
            <>
              <HudButton
                variant="ghost"
                size="sm"
                onClick={() => void runVerification(media, offlineOnly)}
                loading={verifying}
              >
                RE-VERIFY
              </HudButton>
              <HudButton variant="danger" size="sm" onClick={handleSendToTamperLab}>
                OPEN IN TAMPER LAB
              </HudButton>
            </>
          )}
        </div>
      </div>

      {/* DropZone (full when empty, compact bar once loaded) */}
      <DropZone
        onFileSelected={(file) => void handleFileSelected(file)}
        compact={Boolean(media)}
        disabled={verifying}
        currentFilename={media?.filename ?? null}
      />

      {/* Quick reload if user navigated back with a previous recording in memory */}
      {!media && lastShared && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-cyan-400/30 bg-cyan-500/8 px-4 py-3">
          <div className="font-mono text-xs text-cyan-100">
            IN-MEMORY RECORDING AVAILABLE:{" "}
            <span className="font-bold text-white">{lastShared.filename}</span> (
            {(lastShared.bytes.byteLength / 1024).toFixed(1)} KB)
          </div>
          <HudButton
            variant="primary"
            size="sm"
            onClick={() => void runVerification(lastShared, offlineOnly)}
          >
            VERIFY LAST RECORDING
          </HudButton>
        </div>
      )}

      {/* Error alert */}
      {error && (
        <HudPanel kicker="VERIFICATION ERROR" tone="crimson" padding="sm">
          <p className="font-mono text-xs text-rose-200">{error}</p>
        </HudPanel>
      )}

      {/* Loading state */}
      {verifying && (
        <HudPanel kicker="SCANNING CONTAINER" tone="cyan" padding="md">
          <div className="flex items-center gap-3 font-mono text-sm text-cyan-200">
            <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-cyan-300 border-t-transparent" />
            <span>
              Walking ISO-BMFF boxes, replaying SHA-256 chain &amp; querying ledger…
            </span>
          </div>
        </HudPanel>
      )}

      {/* Full Verification Results */}
      {report && media && !verifying && (
        <div className="space-y-6">
          {/* Verdict Banner */}
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800/90 bg-slate-950/85 p-5 shadow-[0_14px_45px_rgba(0,0,0,0.45)]">
            <TrustTierBadge
              tier={report.verification.tier}
              size="lg"
              hardwareAttested={report.verification.hardware_attested}
              showDescription
              className="flex-1"
            />
            <div className="flex flex-col items-end gap-1 font-mono text-xs text-slate-400">
              <span className="font-semibold text-slate-200">{media.filename}</span>
              {media.sourceLabel && <span className="text-cyan-300">{media.sourceLabel}</span>}
              <span>
                {(report.fileSizeBytes / 1024).toFixed(1)} KB ·{" "}
                {report.mp4Info.fragmentCount} fMP4 fragments
              </span>
            </div>
          </div>

          {/* Main 2-column forensic workspace */}
          <div className="grid gap-6 lg:grid-cols-12">
            {/* Left column: Video player + Timeline + Block Inspector + Liveness */}
            <div className="space-y-6 lg:col-span-7">
              {/* Video playback */}
              <HudPanel
                kicker="MEDIA PLAYBACK"
                title={media.filename}
                tone="cyan"
                padding="sm"
                headerRight={
                  <span className="font-mono text-xs text-slate-400 tabular-nums">
                    PLAYHEAD: {(activeTimeMs / 1000).toFixed(2)}s
                  </span>
                }
              >
                <div className="overflow-hidden rounded-lg border border-slate-800 bg-black">
                  {videoUrl ? (
                    <video
                      ref={videoRef}
                      src={videoUrl}
                      controls
                      playsInline
                      onTimeUpdate={(e) => setActiveTimeMs(e.currentTarget.currentTime * 1000)}
                      className="max-h-[380px] w-full object-contain"
                    />
                  ) : (
                    <div className="flex h-56 items-center justify-center font-mono text-xs text-slate-500">
                      LOADING VIDEO STREAM…
                    </div>
                  )}
                </div>
              </HudPanel>

              {/* Soft-bind re-encode recovery card (T15 / D-017) */}
              {report.softLookupMatch && (
                <HudPanel
                  kicker="PERCEPTUAL SOFT-BIND RECOVERY (D-017)"
                  title="Matched Original Ledger Source After Re-Encode"
                  tone="amber"
                  headerRight={
                    <span className="font-mono text-xs text-amber-300">
                      ROW #{report.softLookupMatch.ledger.ledger_index}
                    </span>
                  }
                >
                  <div className="grid gap-3 sm:grid-cols-3 font-mono">
                    <div className="rounded-md border border-slate-800 bg-slate-900/60 px-3.5 py-2.5">
                      <div className="text-[10px] uppercase tracking-wider text-slate-500">
                        Video Match
                      </div>
                      <div className="mt-1 text-xl font-bold text-emerald-300">
                        {report.softLookupMatch.video_match}%
                      </div>
                    </div>
                    <div className="rounded-md border border-slate-800 bg-slate-900/60 px-3.5 py-2.5">
                      <div className="text-[10px] uppercase tracking-wider text-slate-500">
                        Audio Match
                      </div>
                      <div
                        className={`mt-1 text-xl font-bold ${
                          report.softLookupMatch.audio_match >= 65
                            ? "text-emerald-300"
                            : "text-amber-300"
                        }`}
                      >
                        {report.softLookupMatch.audio_match}%
                      </div>
                    </div>
                    <div className="rounded-md border border-slate-800 bg-slate-900/60 px-3.5 py-2.5">
                      <div className="text-[10px] uppercase tracking-wider text-slate-500">
                        Time Alignment
                      </div>
                      <div className="mt-1 text-xl font-bold text-cyan-200">
                        {report.softLookupMatch.offset_s >= 0
                          ? `+${report.softLookupMatch.offset_s}s`
                          : `${report.softLookupMatch.offset_s}s`}
                      </div>
                    </div>
                  </div>
                  <div className="mt-3 rounded border border-amber-400/25 bg-slate-950/80 px-3 py-2 font-mono text-xs text-slate-300">
                    <div>
                      Source session:{" "}
                      <span className="text-amber-200">{report.softLookupMatch.session_id}</span>
                    </div>
                    <div className="mt-0.5 truncate">
                      Original root hash:{" "}
                      <span className="text-slate-400">
                        {report.softLookupMatch.ledger.root_hash}
                      </span>
                    </div>
                  </div>
                </HudPanel>
              )}

              {/* Clickable Domino Hash Chain Timeline */}
              <HudPanel
                kicker="2-SECOND HASH CHAIN"
                title="Interactive Block Timeline (Click any block to seek & inspect)"
                tone={
                  report.verification.tier === "tampered"
                    ? "crimson"
                    : report.verification.tier === "verified_human_original"
                      ? "emerald"
                      : "slate"
                }
              >
                {report.verification.chunks.length > 0 ? (
                  <div className="space-y-4">
                    <BlockTimelineBar
                      blocks={report.verification.chunks}
                      selectedIndex={selectedBlockIndex}
                      activeTimeMs={activeTimeMs}
                      onSelect={handleSelectBlock}
                    />

                    {/* Quick scan block cards */}
                    <div className="grid gap-2 sm:grid-cols-2">
                      {report.verification.chunks.map((chunk) => (
                        <BlockCard
                          key={chunk.index}
                          index={chunk.index}
                          hash={chunk.actual_hash ?? chunk.expected_hash}
                          status={chunk.status}
                          startMs={chunk.start_ms}
                          endMs={chunk.end_ms}
                          selected={selectedBlockIndex === chunk.index}
                          onClick={() => handleSelectBlock(chunk)}
                        />
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="rounded-md border border-dashed border-slate-700 bg-slate-900/50 px-4 py-6 text-center font-mono text-xs text-slate-400">
                    {report.verification.tier === "unverified"
                      ? "NO EMBEDDED PROOF MANIFEST — THIS .MP4 CONTAINS NO HUMANITY PROTOCOL HASH CHAIN."
                      : "NO CHUNK PROOFS AVAILABLE FOR THIS FILE."}
                  </div>
                )}
              </HudPanel>

              {/* Detailed Block Inspector */}
              {selectedChunk && (
                <BlockInspector
                  chunk={selectedChunk}
                  manifestChunk={selectedManifestChunk}
                  onSeek={handleSeek}
                />
              )}

              {/* 3D Liveness Summary (T12 will mount LivenessChart here) */}
              {report.verification.manifest && (
                <HudPanel
                  kicker="3D PHOTOMETRIC LIVENESS"
                  title="Red/Cyan Cheek Reflection Summary"
                  tone={report.verification.liveness_passed ? "emerald" : "crimson"}
                  headerRight={
                    <span className="font-mono text-xs text-slate-300">
                      PRESET: {report.verification.manifest.liveness_summary.preset.toUpperCase()}
                    </span>
                  }
                >
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="rounded-md border border-slate-800 bg-slate-900/60 px-3.5 py-2.5 font-mono">
                      <div className="text-[10px] uppercase tracking-wider text-slate-500">
                        Chromatic Pearson r
                      </div>
                      <div
                        className={`mt-1 text-xl font-bold ${
                          report.verification.liveness_passed ? "text-emerald-300" : "text-rose-300"
                        }`}
                      >
                        {report.verification.manifest.liveness_summary.chromatic_r.toFixed(3)}
                      </div>
                    </div>

                    <div className="rounded-md border border-slate-800 bg-slate-900/60 px-3.5 py-2.5 font-mono">
                      <div className="text-[10px] uppercase tracking-wider text-slate-500">
                        Required Threshold
                      </div>
                      <div className="mt-1 text-xl font-bold text-slate-200">
                        ≥ {report.verification.manifest.liveness_summary.threshold.toFixed(2)}
                      </div>
                    </div>

                    <div className="rounded-md border border-slate-800 bg-slate-900/60 px-3.5 py-2.5 font-mono">
                      <div className="text-[10px] uppercase tracking-wider text-slate-500">
                        Depth Confidence
                      </div>
                      <div className="mt-1 text-xl font-bold text-cyan-200">
                        {Math.round(
                          report.verification.manifest.liveness_summary.depth_confidence * 100,
                        )}
                        %
                      </div>
                    </div>
                  </div>
                  <LivenessChart
                    className="mt-4"
                    manifest={report.verification.manifest}
                    chunkStatuses={report.verification.chunks.map((c) => c.status)}
                  />
                  <PulsePanel className="mt-3" manifest={report.verification.manifest} />
                </HudPanel>
              )}
            </div>

            {/* Right column: Trust Receipt Panel */}
            <div className="lg:col-span-5">
              <TrustReceiptPanel report={report} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
