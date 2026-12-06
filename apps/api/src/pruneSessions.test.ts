import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, test } from "vitest";
import { openLedger } from "./ledger";
import { pruneSessions } from "./pruneSessions";

test("pruning keeps recent sessions and every session backing a public proof", () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-prune-"));
  const path = join(dir, "ledger.sqlite");
  openLedger(path).close();
  const db = new Database(path);
  try {
    db.pragma("foreign_keys = ON");
    const add = db.prepare<[string, string, string, string]>(`
      INSERT INTO sessions (
        session_id, purpose, status, created_at_iso, capture_mode, server_nonce, challenge_seed, device_pub_key
      ) VALUES (?, ?, ?, ?, 'web_desktop', 'nonce', 'seed', 'key')
    `);
    const past = "2026-12-01T00:00:00.000Z";
    add.run("abandoned", "witness", "active", past);
    add.run("gate", "gate", "finalized", past);
    add.run("archived", "witness", "finalized", past);
    add.run("recent", "witness", "active", "2026-12-04T20:00:00.000Z");
    db.exec(`
      INSERT INTO ledger_entries (
        session_id, root_hash, prev_ledger_hash, ledger_hash, manifest_json, hardware_attested, created_at_iso
      ) VALUES ('archived', 'root', 'prev', 'hash', '{}', 0, '2026-12-01T00:00:00.000Z');
      INSERT INTO live_chunks VALUES
        ('abandoned', 0, 'hash', '{}', '2026-12-01T00:00:00.000Z'),
        ('archived', 0, 'hash', '{}', '2026-12-01T00:00:00.000Z');
    `);

    expect(pruneSessions(path, new Date("2026-12-04T00:00:00.000Z"))).toBe(2);
    expect(db.prepare("SELECT session_id FROM sessions ORDER BY session_id").pluck().all()).toEqual(["archived", "recent"]);
    expect(db.prepare("SELECT session_id FROM live_chunks").pluck().all()).toEqual(["archived"]);
    expect(db.prepare("SELECT ledger_hash FROM ledger_entries").pluck().all()).toEqual(["hash"]);
  } finally {
    db.close();
    rmSync(path, { force: true });
    rmdirSync(dir);
  }
});
