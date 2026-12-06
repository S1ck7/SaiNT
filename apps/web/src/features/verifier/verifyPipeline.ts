import {
  API_ROUTES,
  type ProofResponse,
  type SoftLookupRequest,
  type SoftLookupResponse,
  type VerificationResult,
} from "@hp/schema";
import {
  extractFragments,
  readProofUuidBox,
  verifyManifestWebAuthn,
  verifyMp4Buffer,
  walkTopLevelBoxes,
} from "@hp/core";
import { collectFileFingerprints } from "./softbindMedia";

export type LedgerCheckStatus = "matched" | "mismatch" | "not_found" | "offline" | "skipped";
export type SoftLookupStatus = "matched" | "not_found" | "offline" | "skipped";

export interface FullVerificationReport {
  verification: VerificationResult;
  ledgerStatus: LedgerCheckStatus;
  ledgerProof: ProofResponse | null;
  ledgerError: string | null;
  softLookupStatus: SoftLookupStatus;
  softLookupMatch: SoftLookupResponse["match"];
  mp4Info: {
    boxCount: number;
    fragmentCount: number;
    hasProofBox: boolean;
    parseError: string | null;
  };
  fileSizeBytes: number;
  verifiedAtIso: string;
}

export interface VerifyVideoOptions {
  /** Skip network call to GET /api/proof/:id and POST /api/lookup-soft (pure offline verification). */
  offlineOnly?: boolean;
  /** Custom fetch implementation (used by tests). */
  fetchFn?: typeof fetch;
  /** Timeout in ms for the ledger/soft-lookup calls. */
  timeoutMs?: number;
  /** Custom soft-bind fingerprint extractor (defaults to browser collectFileFingerprints). */
  collectFingerprintsFn?: (bytes: Uint8Array) => Promise<SoftLookupRequest>;
}

function isProofResponse(value: unknown): value is ProofResponse {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.ledger === "object" &&
    record.ledger !== null &&
    typeof record.manifest === "object" &&
    record.manifest !== null &&
    typeof (record.ledger as Record<string, unknown>).root_hash === "string"
  );
}

function isSoftLookupResponse(value: unknown): value is SoftLookupResponse {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.match === null) return true;
  if (typeof record.match !== "object" || record.match === null) return false;
  const match = record.match as Record<string, unknown>;
  return (
    typeof match.session_id === "string" &&
    typeof match.video_match === "number" &&
    typeof match.audio_match === "number" &&
    typeof match.offset_s === "number" &&
    typeof match.ledger === "object" &&
    match.ledger !== null
  );
}

/**
 * Full Verifier pipeline:
 * 1. Walks top-level ISO-BMFF boxes and reads the embedded EOF uuid proof manifest.
 * 2. If a manifest exists and online mode is enabled, queries GET /api/proof/:id.
 * 3. Runs @hp/core verifyMp4Buffer with the ledger result (D-010 semantics).
 * 4. If the EOF uuid proof box is absent (e.g. social re-encode) and online mode is enabled,
 *    extracts soft-bind fingerprints and queries POST /api/lookup-soft.
 */
export async function verifyVideoBuffer(
  mp4Bytes: Uint8Array,
  options: VerifyVideoOptions = {},
): Promise<FullVerificationReport> {
  const {
    offlineOnly = false,
    fetchFn = fetch,
    timeoutMs = 4000,
    collectFingerprintsFn,
  } = options;

  const walk = walkTopLevelBoxes(mp4Bytes);
  const fragments = extractFragments(mp4Bytes, walk.boxes);
  const proofBox = readProofUuidBox(mp4Bytes);

  const mp4Info = {
    boxCount: walk.boxes.length,
    fragmentCount: fragments.length,
    hasProofBox: proofBox.status !== "absent",
    parseError: walk.error ?? null,
  };

  let ledgerStatus: LedgerCheckStatus = "skipped";
  let ledgerProof: ProofResponse | null = null;
  let ledgerError: string | null = null;
  let ledgerMatch: boolean | undefined;

  if (proofBox.status === "ok") {
    const manifest = proofBox.manifest;
    if (offlineOnly) {
      ledgerStatus = "offline";
    } else if (manifest.session_id) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchFn(API_ROUTES.proof(encodeURIComponent(manifest.session_id)), {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });

        if (response.ok) {
          const data: unknown = await response.json();
          if (isProofResponse(data)) {
            ledgerProof = data;
            const rootMatches = data.ledger.root_hash === manifest.root_hash;
            const keyMatches = data.manifest.device_pub_key === manifest.device_pub_key;
            const sessionMatches = data.ledger.session_id === manifest.session_id;
            const exactMatch = rootMatches && keyMatches && sessionMatches;
            ledgerMatch = exactMatch;
            ledgerStatus = exactMatch ? "matched" : "mismatch";
          } else {
            ledgerStatus = "offline";
            ledgerError = "Ledger returned an unexpected response payload";
          }
        } else if (response.status === 404) {
          // Session not in this local ledger DB (e.g. offline golden fixture per D-006).
          // Leave ledgerMatch undefined so cryptographic checks still evaluate cleanly.
          ledgerStatus = "not_found";
          ledgerError = "Session ID not found on this local ledger";
        } else if (response.status >= 500) {
          ledgerStatus = "offline";
          ledgerError = "Ledger service unavailable (verified offline)";
        } else {
          ledgerStatus = "offline";
          ledgerError = `Ledger returned HTTP ${response.status}`;
        }
      } catch (err) {
        ledgerStatus = "offline";
        ledgerError =
          err instanceof Error && err.name === "AbortError"
            ? "Ledger request timed out"
            : "Ledger unreachable (verified offline)";
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const hardwareAttested = proofBox.status === "ok" ? await verifyManifestWebAuthn(proofBox.manifest) : false;
  let verification = await verifyMp4Buffer(mp4Bytes, { ledgerMatch, hardwareAttested });

  let softLookupStatus: SoftLookupStatus = "skipped";
  let softLookupMatch: SoftLookupResponse["match"] = null;

  if (proofBox.status === "absent" && verification.tier === "unverified") {
    if (offlineOnly) {
      softLookupStatus = "offline";
    } else {
      const extractor =
        collectFingerprintsFn ??
        (typeof document !== "undefined"
          ? (bytes: Uint8Array) => collectFileFingerprints(bytes, true)
          : undefined);

      if (extractor) {
        try {
          const fingerprints = await extractor(mp4Bytes);
          const hasAnyVideo =
            fingerprints.face_dhashes.some(Boolean) || fingerprints.frame_dhashes.some(Boolean);
          if (hasAnyVideo) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
              const res = await fetchFn(API_ROUTES.lookupSoft, {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify(fingerprints),
                signal: controller.signal,
              });
              if (res.ok) {
                const payload: unknown = await res.json();
                if (isSoftLookupResponse(payload) && payload.match) {
                  softLookupStatus = "matched";
                  softLookupMatch = payload.match;
                  const audioAltered =
                    fingerprints.audio_fingerprints.some(Boolean) &&
                    payload.match.audio_match < 65;
                  const diagnosis = audioAltered
                    ? `WARNING: Visual source verified (${payload.match.video_match}% video match), but AUDIO WAS ALTERED (${payload.match.audio_match}% audio match — possible voice swap).`
                    : `Recovered ledger source via perceptual soft-bind (${payload.match.video_match}% video, ${payload.match.audio_match}% audio, offset ${payload.match.offset_s}s).`;
                  verification = {
                    ...verification,
                    tier: "matched_source_reencoded",
                    ledger_match: true,
                    reasons: [
                      "Embedded EOF uuid proof box stripped (likely re-encoded by a platform).",
                      diagnosis,
                    ],
                  };
                  ledgerStatus = "matched";
                } else {
                  softLookupStatus = "not_found";
                }
              } else {
                softLookupStatus = "offline";
              }
            } catch {
              softLookupStatus = "offline";
            } finally {
              clearTimeout(timer);
            }
          } else {
            softLookupStatus = "not_found";
          }
        } catch {
          softLookupStatus = "skipped";
        }
      }
    }
  }

  return {
    verification,
    ledgerStatus,
    ledgerProof,
    ledgerError,
    softLookupStatus,
    softLookupMatch,
    mp4Info,
    fileSizeBytes: mp4Bytes.byteLength,
    verifiedAtIso: new Date().toISOString(),
  };
}
