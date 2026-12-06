import Database from "better-sqlite3";

/** Remove abandoned captures and expired gate sessions without changing the ledger. */
export function pruneSessions(path: string, before: Date): number {
  const cutoff = before.toISOString();
  const db = new Database(path, { fileMustExist: true, timeout: 10_000 });
  try {
    db.pragma("foreign_keys = ON");
    const stale = `
      SELECT s.session_id FROM sessions s
      WHERE s.created_at_iso < ?
        AND NOT EXISTS (SELECT 1 FROM ledger_entries l WHERE l.session_id = s.session_id)
    `;
    const deleteChunks = db.prepare<[string]>(`DELETE FROM live_chunks WHERE session_id IN (${stale})`);
    const deleteSessions = db.prepare<[string]>(`DELETE FROM sessions WHERE session_id IN (${stale})`);
    const prune = db.transaction(() => {
      deleteChunks.run(cutoff);
      return deleteSessions.run(cutoff).changes;
    });
    return prune.immediate();
  } finally {
    db.close();
  }
}
