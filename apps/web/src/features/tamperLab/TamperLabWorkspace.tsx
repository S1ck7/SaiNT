import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { extractFragments, readProofUuidBox, walkTopLevelBoxes } from "@hp/core";
import { HudButton, HudPanel, formatBlockNumber, sanitizeUiError, truncateHash } from "../../components";
import { getLastRecording } from "../capture/lastRecording";
import {
  extractRouterHandoff,
  getLastSharedMedia,
  normalizeMediaInput,
  setPendingVerifierMedia,
  type NormalizedMediaInput,
} from "../verifier/handoff";
import { AttackCard } from "./AttackCard";
import { CORE_TAMPER_ATTACKS, getAttackSpec, type CoreTamperAttack } from "./attacks";
import { runTamperAttack, type TamperRunResult } from "./tamperClient";

interface SourceInspection {
  fragmentCount: number;
  hasSignedProof: boolean;
  sessionId: string | null;
  rootHash: string | null;
}

function inspectSourceMp4(bytes: Uint8Array): SourceInspection {
  const walk = walkTopLevelBoxes(bytes);
  const fragments = extractFragments(bytes, walk.boxes);
  const proof = readProofUuidBox(bytes);
  if (proof.status === "ok") {
    return {
      fragmentCount: fragments.length,
      hasSignedProof: true,
      sessionId: proof.manifest.session_id,
      rootHash: proof.manifest.root_hash,
    };
  }
  return {
    fragmentCount: fragments.length,
    hasSignedProof: false,
    sessionId: null,
    rootHash: null,
  };
}

export function TamperLabWorkspace() {
  const location = useLocation();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [source, setSource] = useState<NormalizedMediaInput | null>(null);
  const [dragging, setDragging] = useState(false);
  const [runningAttack, setRunningAttack] = useState<CoreTamperAttack | null>(null);
  const [result, setResult] = useState<TamperRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  // Auto-load media from router state, Capture Studio's lastRecording, or Verifier's lastSharedMedia.
  useEffect(() => {
    let cancelled = false;
    const routerPayload = extractRouterHandoff(location.state);
    if (routerPayload) {
      void (async () => {
        try {
          const normalized = await normalizeMediaInput(routerPayload);
          if (!cancelled) {
            setSource(normalized);
            setResult(null);
            setError(null);
          }
        } catch (err) {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : "Failed to load incoming recording");
          }
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    const lastCaptured = getLastRecording();
    if (lastCaptured) {
      setSource({
        bytes: lastCaptured.bytes,
        filename: lastCaptured.fileName,
        sourceLabel: `Last capture (${lastCaptured.sessionId.slice(0, 8)})`,
      });
      return;
    }

    const lastShared = getLastSharedMedia();
    if (lastShared) {
      setSource(lastShared);
    }
  }, [location.key, location.state]);

  // Manage object URL for attacked video preview & download.
  useEffect(() => {
    if (!result) {
      setPreviewUrl(null);
      return;
    }
    const copy = new Uint8Array(result.mp4.byteLength);
    copy.set(result.mp4);
    const blob = new Blob([copy.buffer], { type: "video/mp4" });
    const url = URL.createObjectURL(blob);
    setPreviewUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [result]);

  const inspection = useMemo(
    () => (source ? inspectSourceMp4(source.bytes) : null),
    [source],
  );

  const loadFile = useCallback(async (file: File | undefined) => {
    if (!file) return;
    try {
      const normalized = await normalizeMediaInput({
        file,
        filename: file.name,
        sourceLabel: "Uploaded from disk",
      });
      setSource(normalized);
      setResult(null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to read uploaded .mp4");
    }
  }, []);

  const handleInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    void loadFile(e.target.files?.[0]);
    e.target.value = "";
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    void loadFile(e.dataTransfer.files?.[0]);
  };

  const handleUseLastCapture = () => {
    const rec = getLastRecording();
    if (!rec) return;
    setSource({
      bytes: rec.bytes,
      filename: rec.fileName,
      sourceLabel: `Last capture (${rec.sessionId.slice(0, 8)})`,
    });
    setResult(null);
    setError(null);
  };

  const handleRunAttack = async (attack: CoreTamperAttack) => {
    if (!source || runningAttack) return;
    setRunningAttack(attack);
    setError(null);
    try {
      const runResult = await runTamperAttack(source.bytes, attack, {
        sourceFilename: source.filename,
      });
      setResult(runResult);
    } catch (err) {
      setError(sanitizeUiError(err, "Tamper attack failed. Please retry."));
    } finally {
      setRunningAttack(null);
    }
  };

  const handleRunInVerifier = () => {
    if (!result) return;
    const spec = getAttackSpec(result.attack);
    const sourceLabel = `Tamper Lab // ${spec.title}`;
    setPendingVerifierMedia({
      bytes: result.mp4,
      filename: result.filename,
      sourceLabel,
    });
    navigate("/dev/verify", {
      state: {
        bytes: result.mp4,
        filename: result.filename,
        sourceLabel,
      },
    });
  };

  const lastCaptureAvailable = Boolean(getLastRecording());

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800/80 pb-5">
        <div>
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-rose-300">
            03 // ADVERSARIAL TAMPER LAB
          </p>
          <h1 className="mt-1 text-3xl font-bold tracking-tight text-white">
            FFmpeg Tamper Attack Simulator
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-slate-400">
            Mutate a single 2-second fragment of a signed <code className="font-mono text-slate-200">.mp4</code>{" "}
            while keeping the original EOF <code className="font-mono text-slate-200">uuid</code>{" "}
            proof attached — then send it straight to <strong className="text-slate-200">/verify</strong>{" "}
            to watch the Verifier pinpoint the exact broken block.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {lastCaptureAvailable && (
            <HudButton variant="ghost" size="sm" onClick={handleUseLastCapture}>
              USE LAST CAPTURE
            </HudButton>
          )}
          <HudButton variant="ghost" size="sm" onClick={() => navigate("/dev/capture")}>
            RECORD NEW CLIP
          </HudButton>
        </div>
      </div>

      {/* Source MP4 Drop / Status Panel */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          setDragging(false);
        }}
        onDrop={handleDrop}
        className={[
          "rounded-xl border transition-colors",
          dragging
            ? "border-cyan-300 bg-cyan-500/12"
            : "border-slate-800/90 bg-slate-950/75",
        ].join(" ")}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="video/mp4,.mp4"
          onChange={handleInputChange}
          className="hidden"
          aria-label="Upload signed MP4 for tampering"
        />

        {source && inspection ? (
          <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                <span className="inline-block h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(16,185,129,0.85)]" />
                <span className="font-bold text-white">{source.filename}</span>
                {source.sourceLabel && (
                  <span className="rounded border border-cyan-400/35 bg-cyan-500/12 px-2 py-0.5 text-[10px] uppercase tracking-wider text-cyan-200">
                    {source.sourceLabel}
                  </span>
                )}
                <span
                  className={`rounded border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
                    inspection.hasSignedProof
                      ? "border-emerald-400/40 bg-emerald-500/12 text-emerald-200"
                      : "border-amber-400/40 bg-amber-500/12 text-amber-200"
                  }`}
                >
                  {inspection.hasSignedProof ? "EOF UUID PROOF PRESENT" : "NO UUID PROOF"}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-4 font-mono text-[11px] text-slate-400">
                <span>{(source.bytes.byteLength / 1024).toFixed(1)} KB</span>
                <span>{inspection.fragmentCount} fMP4 blocks</span>
                {inspection.rootHash && (
                  <span title={inspection.rootHash}>
                    ROOT: {truncateHash(inspection.rootHash, 8, 6)}
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <HudButton
                variant="ghost"
                size="sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={Boolean(runningAttack)}
              >
                REPLACE .MP4
              </HudButton>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center px-6 py-10 text-center">
            <p className="font-mono text-xs uppercase tracking-[0.16em] text-amber-300">
              NO TARGET RECORDING LOADED
            </p>
            <h2 className="mt-1.5 text-lg font-semibold text-white">
              Drop a signed <span className="text-cyan-300">.mp4</span> or record one in Capture Studio
            </h2>
            <p className="mt-1 max-w-md text-xs text-slate-400">
              Your latest recording from <code className="font-mono text-slate-300">/capture</code>{" "}
              is loaded here automatically. You can also upload any signed fMP4 clip from disk.
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-3">
              <HudButton variant="primary" size="md" onClick={() => fileInputRef.current?.click()}>
                UPLOAD .MP4
              </HudButton>
              <HudButton variant="ghost" size="md" onClick={() => navigate("/dev/capture")}>
                GO TO /CAPTURE
              </HudButton>
            </div>
          </div>
        )}
      </div>

      {/* Error banner */}
      {error && (
        <HudPanel kicker="TAMPER ENGINE ERROR" tone="crimson" padding="sm">
          <p className="font-mono text-xs text-rose-200">{error}</p>
        </HudPanel>
      )}

      {/* 3 Core Attack Cards */}
      <div className="grid gap-5 md:grid-cols-3">
        {CORE_TAMPER_ATTACKS.map((spec) => (
          <AttackCard
            key={spec.id}
            spec={spec}
            hasSource={Boolean(source)}
            fragmentCount={inspection?.fragmentCount ?? 0}
            running={runningAttack === spec.id}
            anyRunning={Boolean(runningAttack)}
            completed={result?.attack === spec.id}
            onRun={() => void handleRunAttack(spec.id)}
          />
        ))}
      </div>

      {/* Attacked Artifact Output + Run in Verifier CTA */}
      {result && (
        <HudPanel
          kicker="ATTACK COMPLETE // MUTATED ARTEFACT READY"
          title={`${getAttackSpec(result.attack).title} → ${result.filename}`}
          tone="crimson"
          scanlines
          headerRight={
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
              {result.affectedChunks.map((idx) => (
                <span
                  key={idx}
                  className="rounded border border-rose-500/60 bg-rose-500/20 px-2.5 py-1 font-bold text-rose-200"
                >
                  HIT BLOCK {formatBlockNumber(idx)} (INDEX {idx})
                </span>
              ))}
              <span className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-slate-300 tabular-nums">
                {result.elapsedMs} ms
              </span>
            </div>
          }
        >
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Attacked Video Preview */}
            <div className="overflow-hidden rounded-lg border border-rose-500/35 bg-black lg:col-span-7">
              {previewUrl && (
                <video
                  key={previewUrl}
                  src={previewUrl}
                  controls
                  playsInline
                  className="max-h-[320px] w-full object-contain"
                />
              )}
            </div>

            {/* Action & Forensic Summary */}
            <div className="flex flex-col justify-between gap-4 lg:col-span-5">
              <div className="space-y-3 font-mono text-xs">
                <div className="rounded-md border border-slate-800 bg-slate-900/70 px-3.5 py-2.5 space-y-1.5">
                  <div className="flex justify-between gap-3">
                    <span className="text-slate-500">ATTACK</span>
                    <span className="text-rose-200 font-semibold">{result.attack}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-slate-500">AFFECTED BLOCKS</span>
                    <span className="text-rose-200 font-semibold">
                      {result.affectedChunks.length > 0
                        ? result.affectedChunks.map((i) => formatBlockNumber(i)).join(", ")
                        : formatBlockNumber(getAttackSpec(result.attack).targetChunkIndex)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-slate-500">SIZE</span>
                    <span className="text-slate-200">
                      {(result.originalSizeBytes / 1024).toFixed(1)} KB →{" "}
                      {(result.mp4.byteLength / 1024).toFixed(1)} KB
                    </span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-slate-500">EOF UUID BOX</span>
                    <span className="text-emerald-300">RE-APPENDED VERBATIM</span>
                  </div>
                </div>

                <p className="font-sans text-xs leading-relaxed text-slate-300">
                  Untouched fragments remain byte-identical so the Forensic Verifier keeps them
                  green and turns only the mutated block crimson.
                </p>
              </div>

              <div className="flex flex-col gap-2.5">
                <HudButton variant="primary" size="lg" fullWidth onClick={handleRunInVerifier}>
                  RUN IN VERIFIER →
                </HudButton>
                {previewUrl && (
                  <a href={previewUrl} download={result.filename} className="block">
                    <HudButton variant="ghost" size="sm" fullWidth tabIndex={-1}>
                      ↓ DOWNLOAD ATTACKED .MP4
                    </HudButton>
                  </a>
                )}
              </div>
            </div>
          </div>
        </HudPanel>
      )}
    </div>
  );
}
