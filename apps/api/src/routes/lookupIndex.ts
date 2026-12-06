import { CHUNK_MS, type LedgerRecord, type ProofManifest, type SoftLookupResponse } from "@hp/schema";
import type Database from "better-sqlite3";
import {
  findBestAlignedSequence,
  isSoftHash,
  MAX_FINGERPRINT_SECONDS,
  MIN_MATCH_MARGIN,
  MIN_VIDEO_MATCH,
  type SoftAlignment,
  type SoftFingerprints,
} from "@hp/core";

type IndexedLedger = Omit<LedgerRecord, "hardware_attested"> & {
  hardware_attested: number;
  fingerprints_json: string;
};

function hashAt(value: unknown, index: number) {
  if (!Array.isArray(value)) return "";
  const hash: unknown = value[index];
  return isSoftHash(hash) ? hash : "";
}

export function openSoftIndex(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS soft_fingerprints (
      session_id TEXT PRIMARY KEY REFERENCES ledger_entries(session_id),
      fingerprints_json TEXT NOT NULL
    )
  `);
  const insert = db.prepare<[string, string]>("INSERT INTO soft_fingerprints VALUES (?, ?)");
  const candidates = db.prepare<[], IndexedLedger>(`
    SELECT l.ledger_index, l.session_id, l.root_hash, l.prev_ledger_hash, l.ledger_hash,
           l.hardware_attested, l.created_at_iso, s.fingerprints_json
    FROM soft_fingerprints s JOIN ledger_entries l USING (session_id)
  `);

  return {
    add(manifest: ProofManifest) {
      const hashes: SoftFingerprints = { face_dhashes: [], frame_dhashes: [], audio_fingerprints: [] };
      const samplesPerChunk = CHUNK_MS / 1000;
      const maxChunks = MAX_FINGERPRINT_SECONDS / samplesPerChunk;
      for (const chunk of manifest.chunks.slice(0, maxChunks)) {
        for (let second = 0; second < samplesPerChunk; second++) {
          hashes.face_dhashes.push(hashAt(chunk.face_dhashes, second));
          hashes.frame_dhashes.push(hashAt(chunk.frame_dhashes, second));
          hashes.audio_fingerprints.push(hashAt(chunk.audio_fingerprints, second));
        }
      }
      if (hashes.face_dhashes.some(Boolean) || hashes.frame_dhashes.some(Boolean)) {
        insert.run(manifest.session_id, JSON.stringify(hashes));
      }
    },
    lookup(query: SoftFingerprints): SoftLookupResponse {
      let best: { row: IndexedLedger; alignment: SoftAlignment } | undefined;
      let nextScore = 0;
      for (const row of candidates.iterate()) {
        const alignment = findBestAlignedSequence(query, JSON.parse(row.fingerprints_json));
        if (!alignment) continue;
        if (!best || alignment.video_match > best.alignment.video_match) {
          nextScore = best?.alignment.video_match ?? 0;
          best = { row, alignment };
        } else {
          nextScore = Math.max(nextScore, alignment.video_match);
        }
      }
      if (!best || best.alignment.video_match < MIN_VIDEO_MATCH ||
        best.alignment.video_match - nextScore < MIN_MATCH_MARGIN) return { match: null };

      const { fingerprints_json, hardware_attested, ...record } = best.row;
      const ledger: LedgerRecord = { ...record, hardware_attested: hardware_attested === 1 };
      return {
        match: {
          session_id: ledger.session_id,
          offset_s: best.alignment.offset_s,
          video_match: Math.round(best.alignment.video_match * 1000) / 10,
          audio_match: Math.round(best.alignment.audio_match * 1000) / 10,
          ledger,
        },
      };
    },
  };
}
