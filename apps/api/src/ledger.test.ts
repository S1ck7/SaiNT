import { once } from "node:events";
import { mkdtemp, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_ROUTES, GATE_CAPTURE_MS, PROTOCOL_VERSION,
  type ChunkLiveness, type ChunkProof, type FinalizeResponse, type SessionInitResponse, type WsServerMessage,
} from "@hp/schema";
import { expect, test } from "vitest";
import {
  generateDeviceKey,
  generatePqKey,
  HashChain,
  sha256Hex,
  signManifest,
  utf8,
} from "@hp/core";
import { buildServer } from "./server";

type App = ReturnType<typeof buildServer>;
type Socket = Awaited<ReturnType<App["injectWS"]>>;

async function init(app: App, purpose: "witness" | "gate" = "witness", opts: { hybrid?: boolean } = {}) {
  const key = await generateDeviceKey();
  const pq = opts.hybrid ? generatePqKey() : undefined;
  const response = await app.inject({
    method: "POST",
    url: API_ROUTES.sessionInit,
    payload: {
      purpose,
      capture_mode: "web_desktop",
      device_pub_key: key.publicKeyB64,
      ...(pq ? { pq_pub_key: pq.publicKeyB64 } : {}),
    },
  });
  expect(response.statusCode).toBe(200);
  return { session: response.json<SessionInitResponse>(), key, pq };
}

async function sendChunk(socket: Socket, chunk: ChunkProof): Promise<WsServerMessage> {
  const response = once(socket, "message");
  socket.send(JSON.stringify({ type: "chunk", chunk }));
  const [data] = await response;
  return JSON.parse(data.toString());
}

function livenessForWindow(
  schedule: SessionInitResponse["flash_schedule"],
  startMs: number,
  endMs: number,
  mode: "pass" | "flat",
): ChunkLiveness {
  const steps = schedule.filter((s) => s.start_ms + s.duration_ms > startMs && s.start_ms < endMs);
  const states =
    mode === "flat"
      ? steps.map((_, idx) => (idx === 0 ? "neutral" : idx % 2 === 1 ? "left_red_right_cyan" : "left_cyan_right_red"))
      : steps.map((s) => s.polarity);
  const left = states.map((s) => {
    if (mode === "flat" || s === "neutral") return 0;
    return s === "left_red_right_cyan" ? 0.06 : -0.06;
  });
  const right = left.map((v) => (v === 0 ? 0 : -v));
  return {
    flash_states: states,
    left_cheek_rb_delta: left,
    right_cheek_rb_delta: right,
    chromatic_correlation: mode === "pass" ? 0 : 0.99,
    face_detected: true,
  };
}

async function notarizeSession(
  app: App,
  opts: { hybrid?: boolean; livenessMode?: "none" | "pass" | "forged" } = {},
) {
  const { session, key, pq } = await init(app, "witness", { hybrid: opts.hybrid });
  const chain = await HashChain.start(session.session_id, session.server_nonce, key.publicKeyB64);
  expect(session.h0).toBe(chain.h0);
  expect(session.flash_schedule[0]).toEqual({ polarity: "neutral", start_ms: 0, duration_ms: 1000 });
  const last = session.flash_schedule.at(-1)!;
  expect(last.start_ms + last.duration_ms).toBeGreaterThanOrEqual(60_000);

  const livenessMode = opts.livenessMode ?? "none";
  const noneLiveness: ChunkLiveness = {
    flash_states: ["neutral"],
    left_cheek_rb_delta: [0],
    right_cheek_rb_delta: [0],
    chromatic_correlation: 0,
    face_detected: false,
  };
  const firstLiveness =
    livenessMode === "none"
      ? noneLiveness
      : livenessForWindow(session.flash_schedule, 0, 2000, livenessMode === "pass" ? "pass" : "flat");
  const secondLiveness =
    livenessMode === "none"
      ? noneLiveness
      : livenessForWindow(session.flash_schedule, 2000, 4000, livenessMode === "pass" ? "pass" : "flat");

  const first = await chain.append({
    fragmentBytes: Uint8Array.of(1, 2, 3),
    start_ms: 0,
    end_ms: 2000,
    liveness: firstLiveness,
  });
  const second = await chain.append({
    fragmentBytes: Uint8Array.of(4, 5, 6),
    start_ms: 2000,
    end_ms: 4000,
    liveness: secondLiveness,
  });
  const socket = await app.injectWS(API_ROUTES.notarizeWs(session.session_id));
  try {
    expect(await sendChunk(socket, { ...first, prev_hash: "0".repeat(64) })).toMatchObject({
      type: "error", index: 0, reason: "prev_hash does not match last notarized chain_hash",
    });
    expect(await sendChunk(socket, second)).toMatchObject({
      type: "error", index: 1, reason: "Chunk index is out of sequence",
    });
    const firstReceipt = await sendChunk(socket, first);
    expect(firstReceipt).toMatchObject({ type: "receipt", index: 0, chain_hash: first.chain_hash });
    expect(await sendChunk(socket, first)).toEqual(firstReceipt);
    expect(await sendChunk(socket, second)).toMatchObject({
      type: "receipt", index: 1, chain_hash: second.chain_hash,
    });
  } finally {
    socket.terminate();
  }

  const unsigned = {
    protocol_version: PROTOCOL_VERSION,
    session_id: session.session_id,
    server_nonce: session.server_nonce,
    challenge_seed: session.challenge_seed,
    captured_at_iso: new Date().toISOString(),
    capture_mode: "web_desktop" as const,
    device_pub_key: key.publicKeyB64,
    ...(pq ? { pq_pub_key: pq.publicKeyB64 } : {}),
    chunks: chain.chunks,
    root_hash: chain.rootHash,
    liveness_summary: {
      passed: livenessMode !== "none",
      preset: "indoor" as const,
      threshold: 0.55,
      chromatic_r: livenessMode === "forged" ? 0.99 : livenessMode === "pass" ? 0.95 : 0,
      depth_confidence: livenessMode === "none" ? 0 : 0.85,
      sensor_fusion_present: false,
      hardware_attested: false,
    },
  };
  return signManifest(unsigned, key.privateKey, pq);
}

test("notarizes signed sessions, chains ledger rows and retains proofs across restarts", async () => {
  const temp = await mkdtemp(join(tmpdir(), "hp-ledger-"));
  const path = join(temp, "ledger.sqlite");
  let app = buildServer({}, path);
  try {
    const manifest = await notarizeSession(app);
    const url = API_ROUTES.sessionFinalize;
    const proofUrl = API_ROUTES.proof(manifest.session_id);
    expect((await app.inject({ url: proofUrl })).statusCode).toBe(404);

    const edited = { ...manifest, root_hash: "0".repeat(64) };
    const invalid = await app.inject({ method: "POST", url, payload: { manifest: edited } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ error: "Invalid manifest signature" });

    const final = await app.inject({ method: "POST", url, payload: { manifest } });
    expect(final.statusCode).toBe(200);
    const { ledger } = final.json<FinalizeResponse>();
    expect(ledger).toMatchObject({
      ledger_index: 1, root_hash: manifest.root_hash, prev_ledger_hash: "0".repeat(64), hardware_attested: false,
    });
    const hashInput = ledger.prev_ledger_hash + ledger.root_hash + ledger.session_id + ledger.created_at_iso;
    expect(ledger.ledger_hash).toBe(await sha256Hex(utf8(hashInput)));
    expect((await app.inject({ method: "POST", url, payload: { manifest } })).json()).toEqual(final.json());

    await app.close();
    app = buildServer({}, path);
    const proof = await app.inject({ url: proofUrl });
    expect(proof.statusCode).toBe(200);
    expect(proof.json()).toEqual({ ledger, manifest, live_chunks_notarized: 2, live_chain_matches_manifest: true });

    const next = await notarizeSession(app);
    const second = await app.inject({ method: "POST", url, payload: { manifest: next } });
    expect(second.statusCode).toBe(200);
    expect(second.json<FinalizeResponse>().ledger).toMatchObject({
      ledger_index: 2, prev_ledger_hash: ledger.ledger_hash,
    });
  } finally {
    await app.close();
    await unlink(path);
    await rmdir(temp);
  }
});

test("verifies hybrid PQ signatures and server-side liveness scoring on finalize", async () => {
  const app = buildServer();
  try {
    // 1. Valid hybrid PQ + opposing cheek deltas matching server schedule -> 200 OK
    const validHybrid = await notarizeSession(app, { hybrid: true, livenessMode: "pass" });
    const badPq = {
      ...validHybrid,
      pq_signature: (validHybrid.pq_signature![0] === "A" ? "B" : "A") + validHybrid.pq_signature!.slice(1),
    };
    const rejectedBadPq = await app.inject({
      method: "POST",
      url: API_ROUTES.sessionFinalize,
      payload: { manifest: badPq },
    });
    expect(rejectedBadPq.statusCode).toBe(400);
    expect(rejectedBadPq.json()).toEqual({ error: "Invalid manifest signature" });

    const acceptedHybrid = await app.inject({
      method: "POST",
      url: API_ROUTES.sessionFinalize,
      payload: { manifest: validHybrid },
    });
    expect(acceptedHybrid.statusCode).toBe(200);

    // 2. D-016 #2: Forged manifest claiming passed=true, chromatic_r=0.99 with flat deltas -> 400 rejected
    const forged = await notarizeSession(app, { livenessMode: "forged" });
    const rejectedForged = await app.inject({
      method: "POST",
      url: API_ROUTES.sessionFinalize,
      payload: { manifest: forged },
    });
    expect(rejectedForged.statusCode).toBe(400);
    expect(rejectedForged.json()).toEqual({ error: "Liveness telemetry failed server verification" });
  } finally {
    await app.close();
  }
});

test("initializes a five-second gate schedule", async () => {
  const app = buildServer();
  try {
    const { session } = await init(app, "gate");
    const last = session.flash_schedule.at(-1)!;
    expect(last.start_ms + last.duration_ms).toBe(GATE_CAPTURE_MS);
    await expect(app.injectWS(API_ROUTES.notarizeWs(session.session_id))).rejects.toThrow("404");
  } finally {
    await app.close();
  }
});
