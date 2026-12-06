import { HudPanel, truncateHash } from "../../components";
import type { FullVerificationReport, LedgerCheckStatus } from "./verifyPipeline";

export interface TrustReceiptPanelProps {
  report: FullVerificationReport;
}

type CheckState = "pass" | "fail" | "warn" | "neutral";

function CheckRow({
  label,
  value,
  state,
}: {
  label: string;
  value: string;
  state: CheckState;
}) {
  const pill =
    state === "pass"
      ? "border-emerald-400/45 bg-emerald-500/15 text-emerald-200"
      : state === "fail"
        ? "border-rose-500/55 bg-rose-500/18 text-rose-200"
        : state === "warn"
          ? "border-amber-400/45 bg-amber-500/15 text-amber-200"
          : "border-slate-600/50 bg-slate-800/60 text-slate-300";

  return (
    <div className="flex items-center justify-between gap-3 border-b border-slate-800/70 py-2 last:border-b-0">
      <span className="font-mono text-xs uppercase tracking-wider text-slate-400">{label}</span>
      <span
        className={`rounded border px-2 py-0.5 font-mono text-[11px] font-semibold uppercase tracking-wider ${pill}`}
      >
        {value}
      </span>
    </div>
  );
}

function MetaRow({
  label,
  value,
  fullValue,
}: {
  label: string;
  value: string;
  fullValue?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 font-mono text-xs">
      <span className="shrink-0 text-[11px] uppercase tracking-wider text-slate-500">{label}</span>
      <span
        className="truncate text-right text-slate-200"
        title={fullValue ?? value}
      >
        {value}
      </span>
    </div>
  );
}

function ledgerRowProps(
  status: LedgerCheckStatus,
  ledgerIndex: number | null,
): { value: string; state: CheckState } {
  switch (status) {
    case "matched":
      return {
        value: ledgerIndex !== null ? `MATCHED · ROW #${ledgerIndex}` : "MATCHED",
        state: "pass",
      };
    case "mismatch":
      return { value: "ROOT HASH MISMATCH", state: "fail" };
    case "not_found":
      return { value: "NOT ON LOCAL LEDGER", state: "warn" };
    case "offline":
      return { value: "OFFLINE (SKIPPED)", state: "neutral" };
    case "skipped":
      return { value: "N/A (NO PROOF)", state: "neutral" };
  }
}

export function TrustReceiptPanel({ report }: TrustReceiptPanelProps) {
  const { verification, ledgerStatus, ledgerProof, ledgerError, mp4Info } = report;
  const { manifest } = verification;

  const panelTone =
    verification.tier === "verified_human_original"
      ? "emerald"
      : verification.tier === "tampered"
        ? "crimson"
        : verification.tier === "matched_source_reencoded"
          ? "amber"
          : "slate";

  const ledgerDisplay = ledgerRowProps(ledgerStatus, ledgerProof?.ledger.ledger_index ?? null);
  const validBlocks = verification.chunks.filter((c) => c.status === "valid").length;
  const totalBlocks = verification.chunks.length;

  return (
    <HudPanel
      kicker="TRUST RECEIPT // CRYPTOGRAPHIC AUDIT"
      title="Provenance & Ledger Receipt"
      tone={panelTone}
      scanlines
    >
      <div className="space-y-5">
        {/* Core cryptographic checks */}
        <div>
          <CheckRow
            label="EOF MP4 uuid Box"
            value={mp4Info.hasProofBox ? "PRESENT" : "ABSENT"}
            state={mp4Info.hasProofBox ? "pass" : "neutral"}
          />
          <CheckRow
            label="Ed25519 Signature"
            value={!manifest ? "NO MANIFEST" : verification.signature_valid ? "VALID" : "INVALID"}
            state={!manifest ? "neutral" : verification.signature_valid ? "pass" : "fail"}
          />
          <CheckRow
            label="2s Hash Chain"
            value={
              !manifest
                ? "NOT CHECKED"
                : verification.chain_valid
                  ? `INTACT (${validBlocks}/${totalBlocks})`
                  : `BROKEN (${validBlocks}/${totalBlocks})`
            }
            state={!manifest ? "neutral" : verification.chain_valid ? "pass" : "fail"}
          />
          <CheckRow
            label="3D Red/Cyan Liveness"
            value={
              !manifest
                ? "NO TELEMETRY"
                : verification.liveness_passed
                  ? `PASS · r=${manifest.liveness_summary.chromatic_r.toFixed(2)}`
                  : `FAIL · r=${manifest.liveness_summary.chromatic_r.toFixed(2)}`
            }
            state={!manifest ? "neutral" : verification.liveness_passed ? "pass" : "fail"}
          />
          <CheckRow
            label="Public Ledger"
            value={ledgerDisplay.value}
            state={ledgerDisplay.state}
          />
          <CheckRow
            label="Public Anchor"
            value={
              ledgerProof?.ledger.anchor
                ? `ANCHORED · CHAIN #${ledgerProof.ledger.anchor.chain_id}`
                : "NOT ANCHORED"
            }
            state={ledgerProof?.ledger.anchor ? "pass" : "neutral"}
          />
          <CheckRow
            label="Hardware Attestation"
            value={verification.hardware_attested ? "WEBAUTHN PASSKEY" : "SESSION KEY ONLY"}
            state={verification.hardware_attested ? "pass" : "neutral"}
          />
          <CheckRow
            label="Post-Quantum Signature"
            value={
              !manifest
                ? "NO SIGNATURE"
                : verification.quantum_safe
                  ? "QUANTUM-SAFE (ML-DSA-65)"
                  : manifest.pq_pub_key
                    ? "ML-DSA-65 INVALID"
                    : "CLASSICAL ONLY (ED25519)"
            }
            state={!manifest ? "neutral" : verification.quantum_safe ? "pass" : manifest.pq_pub_key ? "fail" : "neutral"}
          />
        </div>

        {/* Manifest metadata */}
        {manifest && (
          <div className="rounded-md border border-slate-800/80 bg-slate-950/70 px-3.5 py-2.5">
            <div className="mb-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-cyan-300">
              EMBEDDED PROOF MANIFEST
            </div>
            <MetaRow label="Session ID" value={manifest.session_id} />
            <MetaRow
              label="Captured At"
              value={new Date(manifest.captured_at_iso).toLocaleString()}
              fullValue={manifest.captured_at_iso}
            />
            <MetaRow label="Capture Mode" value={manifest.capture_mode} />
            <MetaRow
              label="Server Nonce"
              value={truncateHash(manifest.server_nonce, 10, 6)}
              fullValue={manifest.server_nonce}
            />
            <MetaRow
              label="Device Ed25519"
              value={truncateHash(manifest.device_pub_key, 10, 8)}
              fullValue={manifest.device_pub_key}
            />
            <MetaRow
              label="Root Hash"
              value={truncateHash(manifest.root_hash, 12, 8)}
              fullValue={manifest.root_hash}
            />
            <MetaRow
              label="Liveness Preset"
              value={`${manifest.liveness_summary.preset} (min r=${manifest.liveness_summary.threshold})`}
            />
          </div>
        )}

        {/* Ledger record receipt */}
        {ledgerProof && (
          <div className="rounded-md border border-emerald-400/30 bg-emerald-500/8 px-3.5 py-2.5">
            <div className="mb-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-emerald-300">
              APPEND-ONLY LEDGER RECORD
            </div>
            <MetaRow label="Ledger Index" value={`#${ledgerProof.ledger.ledger_index}`} />
            <MetaRow
              label="Ledger Hash"
              value={truncateHash(ledgerProof.ledger.ledger_hash, 12, 8)}
              fullValue={ledgerProof.ledger.ledger_hash}
            />
            <MetaRow
              label="Prev Ledger Hash"
              value={truncateHash(ledgerProof.ledger.prev_ledger_hash, 12, 8)}
              fullValue={ledgerProof.ledger.prev_ledger_hash}
            />
            <MetaRow
              label="Live WS Blocks"
              value={`${ledgerProof.live_chunks_notarized} notarized (${ledgerProof.live_chain_matches_manifest ? "MATCH" : "DIFF"})`}
            />
            <MetaRow
              label="Notarized At"
              value={new Date(ledgerProof.ledger.created_at_iso).toLocaleString()}
              fullValue={ledgerProof.ledger.created_at_iso}
            />
            {ledgerProof.ledger.anchor && (
              <>
                <MetaRow
                  label="Anchor Chain"
                  value={`Chain #${ledgerProof.ledger.anchor.chain_id}`}
                />
                <MetaRow
                  label="Anchor Contract"
                  value={truncateHash(ledgerProof.ledger.anchor.contract, 10, 8)}
                  fullValue={ledgerProof.ledger.anchor.contract}
                />
                <MetaRow
                  label="Anchor Tx"
                  value={truncateHash(ledgerProof.ledger.anchor.tx_hash, 12, 8)}
                  fullValue={ledgerProof.ledger.anchor.tx_hash}
                />
                <MetaRow
                  label="Anchored At"
                  value={new Date(ledgerProof.ledger.anchor.anchored_at_iso).toLocaleString()}
                  fullValue={ledgerProof.ledger.anchor.anchored_at_iso}
                />
              </>
            )}
          </div>
        )}

        {/* Ledger error / offline note */}
        {ledgerError && !ledgerProof && (
          <div className="rounded-md border border-amber-400/30 bg-amber-500/8 px-3 py-2 font-mono text-[11px] text-amber-200">
            LEDGER NOTE: {ledgerError}
          </div>
        )}

        {/* Diagnostic reasons */}
        {verification.reasons.length > 0 && (
          <div className="rounded-md border border-slate-800/80 bg-slate-900/60 px-3.5 py-2.5">
            <div className="mb-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-400">
              FORENSIC FINDINGS ({verification.reasons.length})
            </div>
            <ul className="space-y-1 text-xs leading-relaxed text-slate-300">
              {verification.reasons.map((reason, idx) => (
                <li key={`${idx}-${reason}`} className="flex gap-2">
                  <span className="font-mono text-cyan-400">▸</span>
                  <span>{reason}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Container telemetry */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/70 pt-3 font-mono text-[11px] text-slate-500">
          <span>
            MP4: {mp4Info.boxCount} boxes · {mp4Info.fragmentCount} fragments
          </span>
          <span>{(report.fileSizeBytes / 1024).toFixed(1)} KB</span>
        </div>
      </div>
    </HudPanel>
  );
}
