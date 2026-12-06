import { randomBytes, randomUUID } from "node:crypto";
import {
  GATE_CAPTURE_MS,
  RECORD_MAX_MS,
  type ChunkProof,
  type FinalizeResponse,
  type LedgerRecord,
  type ProofManifest,
  type ProofResponse,
  type SessionInitRequest,
  type SessionInitResponse,
  type WsReceipt,
} from "@hp/schema";
import {
  canonicalJSON,
  computeH0,
  concatBytes,
  sha256Hex,
  utf8,
  verifyManifestSignatures,
  verifyManifestWebAuthn,
} from "@hp/core";
import { flashScheduleFromSeed, scoreManifestLiveness, witnessFlashSchedule } from "@hp/liveness";
import Database from "better-sqlite3";
import { createAnchorQueue, type AnchorReceipt } from "./chain/anchor";
import { openSoftIndex } from "./routes/lookupIndex";

interface SessionRow {
  session_id: string;
  server_nonce: string;
  challenge_seed: string;
  device_pub_key: string;
  pq_pub_key: string | null;
  h0: string;
  capture_mode: SessionInitRequest["capture_mode"];
  purpose: SessionInitRequest["purpose"];
  status: "active" | "finalized";
  created_at_iso: string;
}

interface ChunkRow {
  chunk_index: number;
  chain_hash: string;
  proof_json: string;
  received_at_iso: string;
}

interface LedgerRow extends Omit<LedgerRecord, "hardware_attested" | "anchor"> {
  hardware_attested: number;
  manifest_json: string;
  anchor_chain_id: number | null;
  anchor_contract: string | null;
  anchor_tx_hash: string | null;
  anchor_at_iso: string | null;
}

interface FinalizeError {
  status: 400 | 404 | 409;
  error: string;
}

function ledgerRecord(row: LedgerRow): LedgerRecord {
  const {
    manifest_json,
    hardware_attested,
    anchor_chain_id,
    anchor_contract,
    anchor_tx_hash,
    anchor_at_iso,
    ...record
  } = row;
  const anchor =
    anchor_chain_id !== null && anchor_contract && anchor_tx_hash && anchor_at_iso
      ? {
          chain_id: anchor_chain_id,
          contract: anchor_contract,
          tx_hash: anchor_tx_hash,
          anchored_at_iso: anchor_at_iso,
        }
      : undefined;
  return {
    ...record,
    hardware_attested: hardware_attested === 1,
    ...(anchor ? { anchor } : {}),
  };
}

function receipt(row: ChunkRow): WsReceipt {
  return {
    type: "receipt",
    index: row.chunk_index,
    chain_hash: row.chain_hash,
    received_at_iso: row.received_at_iso,
  };
}

function liveChainMatches(chunks: ChunkRow[], manifest: ProofManifest) {
  return (
    chunks.length === manifest.chunks.length &&
    chunks.at(-1)?.chain_hash === manifest.root_hash &&
    chunks.every((row, index) => row.proof_json === canonicalJSON(manifest.chunks[index]))
  );
}

/**
 * Verifies that every chunk's `flash_states` aligns with the server's deterministic schedule
 * derived from `challenge_seed` (preventing clients from inventing convenient flash polarities).
 */
function chunksMatchServerSchedule(manifest: ProofManifest, challengeSeed: string): boolean {
  const totalEndMs = manifest.chunks.reduce((max, c) => Math.max(max, c.end_ms), 60_000);
  const schedule = witnessFlashSchedule(challengeSeed, totalEndMs); // only witness sessions are finalized here
  for (const chunk of manifest.chunks) {
    const expected = schedule
      .filter((step) => step.start_ms + step.duration_ms > chunk.start_ms && step.start_ms < chunk.end_ms)
      .map((step) => step.polarity);
    const actual = chunk.liveness.flash_states;
    // Allow either exact overlap match or prefix when the last chunk ended slightly early
    if (actual.length === 0 || actual.length > expected.length + 1) return false;
    for (let i = 0; i < Math.min(actual.length, expected.length); i++) {
      if (actual[i] !== expected[i]) return false;
    }
  }
  return true;
}

export function openLedger(path: string) {
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      server_nonce TEXT NOT NULL,
      challenge_seed TEXT NOT NULL,
      device_pub_key TEXT NOT NULL,
      pq_pub_key TEXT,
      h0 TEXT NOT NULL DEFAULT '',
      capture_mode TEXT NOT NULL,
      purpose TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at_iso TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS live_chunks (
      session_id TEXT NOT NULL REFERENCES sessions(session_id),
      chunk_index INTEGER NOT NULL,
      chain_hash TEXT NOT NULL,
      proof_json TEXT NOT NULL,
      received_at_iso TEXT NOT NULL,
      PRIMARY KEY (session_id, chunk_index)
    );
    CREATE TABLE IF NOT EXISTS ledger_entries (
      ledger_index INTEGER PRIMARY KEY,
      session_id TEXT UNIQUE NOT NULL REFERENCES sessions(session_id),
      root_hash TEXT NOT NULL,
      prev_ledger_hash TEXT NOT NULL,
      ledger_hash TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      hardware_attested INTEGER NOT NULL,
      created_at_iso TEXT NOT NULL,
      anchor_chain_id INTEGER,
      anchor_contract TEXT,
      anchor_tx_hash TEXT,
      anchor_at_iso TEXT
    );
  `);

  // Safe migration if opening an existing pre-T28 / pre-T37 ledger.sqlite
  for (const colSql of [
    "ALTER TABLE sessions ADD COLUMN pq_pub_key TEXT",
    "ALTER TABLE sessions ADD COLUMN h0 TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE ledger_entries ADD COLUMN anchor_chain_id INTEGER",
    "ALTER TABLE ledger_entries ADD COLUMN anchor_contract TEXT",
    "ALTER TABLE ledger_entries ADD COLUMN anchor_tx_hash TEXT",
    "ALTER TABLE ledger_entries ADD COLUMN anchor_at_iso TEXT",
  ]) {
    try {
      db.exec(colSql);
    } catch {
      // column already exists
    }
  }

  const softIndex = openSoftIndex(db);

  const insertSession = db.prepare<SessionRow>(`
    INSERT INTO sessions (
      session_id, server_nonce, challenge_seed, device_pub_key, pq_pub_key, h0,
      capture_mode, purpose, status, created_at_iso
    ) VALUES (
      @session_id, @server_nonce, @challenge_seed, @device_pub_key, @pq_pub_key, @h0,
      @capture_mode, @purpose, @status, @created_at_iso
    )
  `);
  const findSession = db.prepare<[string], SessionRow>("SELECT * FROM sessions WHERE session_id = ?");
  const markFinalized = db.prepare<[string]>("UPDATE sessions SET status = 'finalized' WHERE session_id = ?");
  const consumeGateSession = db.prepare<[string, string, string]>(`
    UPDATE sessions SET status = 'finalized'
    WHERE session_id = ? AND purpose = 'gate' AND status = 'active'
      AND created_at_iso > ? AND created_at_iso <= ?
  `);
  const insertChunk = db.prepare<ChunkRow & { session_id: string }>(`
    INSERT INTO live_chunks VALUES (@session_id, @chunk_index, @chain_hash, @proof_json, @received_at_iso)
  `);
  const findChunk = db.prepare<[string, number], ChunkRow>(
    "SELECT * FROM live_chunks WHERE session_id = ? AND chunk_index = ?",
  );
  const lastChunk = db.prepare<[string], ChunkRow>(
    "SELECT * FROM live_chunks WHERE session_id = ? ORDER BY chunk_index DESC LIMIT 1",
  );
  const listChunks = db.prepare<[string], ChunkRow>(
    "SELECT * FROM live_chunks WHERE session_id = ? ORDER BY chunk_index",
  );
  const findEntry = db.prepare<[string], LedgerRow>("SELECT * FROM ledger_entries WHERE session_id = ?");
  const lastEntry = db.prepare<[], Pick<LedgerRow, "ledger_hash">>(
    "SELECT ledger_hash FROM ledger_entries ORDER BY ledger_index DESC LIMIT 1",
  );
  const insertEntry = db.prepare<
    Omit<
      LedgerRow,
      "ledger_index" | "anchor_chain_id" | "anchor_contract" | "anchor_tx_hash" | "anchor_at_iso"
    >,
    LedgerRow
  >(`
    INSERT INTO ledger_entries (
      session_id, root_hash, prev_ledger_hash, ledger_hash, manifest_json, hardware_attested, created_at_iso
    ) VALUES (
      @session_id, @root_hash, @prev_ledger_hash, @ledger_hash, @manifest_json, @hardware_attested, @created_at_iso
    ) RETURNING *
  `);
  const updateAnchor = db.prepare<[number, string, string, string, string]>(`
    UPDATE ledger_entries
    SET anchor_chain_id = ?, anchor_contract = ?, anchor_tx_hash = ?, anchor_at_iso = ?
    WHERE session_id = ? AND anchor_tx_hash IS NULL
  `);

  let closed = false;
  const anchorQueue = createAnchorQueue((sessionId: string, anchor: AnchorReceipt) => {
    if (closed) return;
    try {
      updateAnchor.run(
        anchor.chain_id,
        anchor.contract,
        anchor.tx_hash,
        anchor.anchored_at_iso,
        sessionId,
      );
    } catch {
      // Ignore if DB was closed while background anchor was in flight
    }
  });

  const notarize = db.transaction((sessionId: string, chunk: ChunkProof): WsReceipt | string => {
    const session = findSession.get(sessionId);
    if (!session || session.purpose !== "witness") return "Unknown witness session";
    if (session.status === "finalized") return "Session is already finalized";

    const proofJson = canonicalJSON(chunk);
    const existing = findChunk.get(sessionId, chunk.index);
    if (existing) {
      return existing.proof_json === proofJson ? receipt(existing) : "Chunk index has already been notarized";
    }

    const previous = lastChunk.get(sessionId);
    if (chunk.index !== (previous?.chunk_index ?? -1) + 1) return "Chunk index is out of sequence";
    if (chunk.prev_hash !== (previous?.chain_hash ?? session.h0)) {
      return "prev_hash does not match last notarized chain_hash";
    }

    const row: ChunkRow = {
      chunk_index: chunk.index,
      chain_hash: chunk.chain_hash,
      proof_json: proofJson,
      received_at_iso: new Date().toISOString(),
    };
    insertChunk.run({ ...row, session_id: sessionId });
    return receipt(row);
  });

  const finalizeTx = db.transaction(
    (
      manifest: ProofManifest,
      signatureValid: boolean,
      hardwareAttested: boolean,
      expectedPrevHash: string,
      ledgerHash: string,
      createdAt: string,
    ): FinalizeResponse | FinalizeError | "retry" => {
      const session = findSession.get(manifest.session_id);
      if (!session || session.purpose !== "witness") {
        return { status: 404, error: "Unknown witness session" };
      }
      if (
        manifest.device_pub_key !== session.device_pub_key ||
        (manifest.pq_pub_key ?? null) !== (session.pq_pub_key ?? null) ||
        manifest.server_nonce !== session.server_nonce ||
        manifest.challenge_seed !== session.challenge_seed ||
        manifest.capture_mode !== session.capture_mode
      ) {
        return { status: 400, error: "Manifest does not match the initialized session" };
      }

      const manifestJson = canonicalJSON(manifest);
      const existing = findEntry.get(session.session_id);
      if (existing) {
        return existing.manifest_json === manifestJson
          ? { ok: true, ledger: ledgerRecord(existing) }
          : { status: 409, error: "Session was finalized with a different manifest" };
      }
      if (!signatureValid) return { status: 400, error: "Invalid manifest signature" };
      if (!liveChainMatches(listChunks.all(session.session_id), manifest)) {
        return { status: 409, error: "Manifest does not match the notarized live chunks" };
      }

      // #2 / D-036: Never trust client-claimed liveness pass; verify schedule alignment and,
      // when active flash steps exist, recompute chromatic correlation from raw cheek deltas.
      // Fully neutral witness schedules have no light check and verify via signatures + chain.
      if (manifest.liveness_summary.passed) {
        const scheduleOk = chunksMatchServerSchedule(manifest, session.challenge_seed);
        const hasActiveFlash = manifest.chunks.some((c) =>
          c.liveness.flash_states.some((p) => p !== "neutral"),
        );
        const recomputed = scoreManifestLiveness(manifest.chunks, manifest.liveness_summary.preset);
        if (!scheduleOk || (hasActiveFlash && !recomputed.passed)) {
          return { status: 400, error: "Liveness telemetry failed server verification" };
        }
      }

      const prevHash = lastEntry.get()?.ledger_hash ?? "0".repeat(64);
      if (prevHash !== expectedPrevHash) return "retry";

      const row = insertEntry.get({
        session_id: manifest.session_id,
        root_hash: manifest.root_hash,
        prev_ledger_hash: prevHash,
        ledger_hash: ledgerHash,
        manifest_json: manifestJson,
        hardware_attested: hardwareAttested ? 1 : 0,
        created_at_iso: createdAt,
      });
      if (!row) throw new Error("Ledger insert did not return a row");
      softIndex.add(manifest);
      markFinalized.run(session.session_id);
      return { ok: true, ledger: ledgerRecord(row) };
    },
  );

  return {
    close: () => {
      closed = true;
      db.close();
    },
    waitForPendingAnchors: () => anchorQueue.flush(),
    findSession: (id: string) => findSession.get(id),
    lookupSoft: softIndex.lookup,
    consumeGateSession: (id: string, cutoffIso: string, nowIso: string) =>
      consumeGateSession.run(id, cutoffIso, nowIso).changes === 1,
    async init(request: SessionInitRequest): Promise<SessionInitResponse> {
      const sessionId = randomUUID();
      const serverNonce = randomBytes(32).toString("hex");
      const challengeSeed = randomBytes(32).toString("hex");
      const h0 = await computeH0(sessionId, serverNonce, request.device_pub_key);
      const session: SessionRow = {
        session_id: sessionId,
        server_nonce: serverNonce,
        challenge_seed: challengeSeed,
        device_pub_key: request.device_pub_key,
        pq_pub_key: request.pq_pub_key ?? null,
        h0,
        capture_mode: request.capture_mode,
        purpose: request.purpose,
        status: "active",
        created_at_iso: new Date().toISOString(),
      };
      insertSession.run(session);
      return {
        session_id: session.session_id,
        server_nonce: session.server_nonce,
        challenge_seed: session.challenge_seed,
        h0,
        flash_schedule:
          session.purpose === "gate"
            ? flashScheduleFromSeed(session.challenge_seed, GATE_CAPTURE_MS)
            : witnessFlashSchedule(session.challenge_seed, RECORD_MAX_MS),
      };
    },
    notarize: notarize.immediate,
    async finalize(manifest: ProofManifest): Promise<FinalizeResponse | FinalizeError> {
      const sigs = await verifyManifestSignatures(manifest);
      const signatureValid = sigs.valid;
      const hardwareAttested = manifest.webauthn_attestation
        ? await verifyManifestWebAuthn(manifest)
        : false;

      for (let attempt = 0; attempt < 5; attempt++) {
        const prevHash = lastEntry.get()?.ledger_hash ?? "0".repeat(64);
        const createdAt = new Date().toISOString();
        const ledgerHash = await sha256Hex(
          concatBytes(utf8(prevHash), utf8(manifest.root_hash), utf8(manifest.session_id), utf8(createdAt)),
        );
        const result = finalizeTx.immediate(
          manifest,
          signatureValid,
          hardwareAttested,
          prevHash,
          ledgerHash,
          createdAt,
        );
        if (result !== "retry") {
          if ("ok" in result && result.ok && !result.ledger.anchor) {
            anchorQueue.enqueue(manifest.session_id, manifest.root_hash);
          }
          return result;
        }
      }
      return { status: 409, error: "Ledger busy, please retry finalization" };
    },
    proof(sessionId: string): ProofResponse | undefined {
      const row = findEntry.get(sessionId);
      if (!row) return undefined;
      const manifest: ProofManifest = JSON.parse(row.manifest_json);
      const chunks = listChunks.all(sessionId);
      return {
        ledger: ledgerRecord(row),
        manifest,
        live_chunks_notarized: chunks.length,
        live_chain_matches_manifest: liveChainMatches(chunks, manifest),
      };
    },
  };
}
