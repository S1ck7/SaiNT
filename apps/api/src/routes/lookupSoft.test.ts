import { once } from "node:events";
import { readFile } from "node:fs/promises";
import {
  API_ROUTES, PROTOCOL_VERSION, type SessionInitResponse, type SoftLookupResponse,
} from "@hp/schema";
import { expect, test } from "vitest";
import {
  extractFragments, generateDeviceKey, HashChain, signManifest,
} from "@hp/core";
import { buildServer } from "../server";

const fixture = new URL("../../../../packages/core/test/fixtures/sample-webcodecs.mp4", import.meta.url);
const frames = ["01a5b789d3ee1122", "67432100ffedcba9", "20cf5523a971864e", "e38e7146529d8c50",
  "a6860f00bfe395c7", "888feb1e782aa0b4", "851f205cf4ebecab", "5a21ee5a71ff5b67"];

test("indexes only finalized recordings and recovers a trimmed source", async () => {
  const app = buildServer();
  try {
    const bytes = await readFile(fixture);
    const device = await generateDeviceKey();
    const init = await app.inject({
      method: "POST",
      url: API_ROUTES.sessionInit,
      payload: { purpose: "witness", capture_mode: "web_desktop", device_pub_key: device.publicKeyB64 },
    });
    const session = init.json<SessionInitResponse>();
    const chain = await HashChain.start(session.session_id, session.server_nonce, device.publicKeyB64);
    const socket = await app.injectWS(API_ROUTES.notarizeWs(session.session_id));
    try {
      for (const [index, fragment] of extractFragments(bytes).entries()) {
        const proof = await chain.append({
          start_ms: index * 2000, end_ms: (index + 1) * 2000, fragmentBytes: fragment.bytes,
          liveness: {
            flash_states: [], left_cheek_rb_delta: [], right_cheek_rb_delta: [],
            chromatic_correlation: 0, face_detected: false,
          },
          frame_dhashes: frames.slice(index * 2, index * 2 + 2),
          audio_fingerprints: ["fefefefefefefefe", "fefefefefefefefe"],
        });
        const response = once(socket, "message");
        socket.send(JSON.stringify({ type: "chunk", chunk: proof }));
        const [data] = await response;
        expect(JSON.parse(data.toString())).toMatchObject({ type: "receipt", index });
      }
    } finally {
      socket.terminate();
    }

    const lookup = (frame_dhashes: string[]) => app.inject({
      method: "POST", url: API_ROUTES.lookupSoft,
      payload: { frame_dhashes, face_dhashes: [], audio_fingerprints: [] },
    });
    expect((await lookup(frames.slice(2))).json()).toEqual({ match: null });
    expect((await lookup(["bogus"])).statusCode).toBe(400);

    const manifest = await signManifest({
      protocol_version: PROTOCOL_VERSION,
      session_id: session.session_id,
      server_nonce: session.server_nonce,
      challenge_seed: session.challenge_seed,
      captured_at_iso: new Date().toISOString(),
      capture_mode: "web_desktop",
      device_pub_key: device.publicKeyB64,
      chunks: chain.chunks,
      root_hash: chain.rootHash,
      liveness_summary: {
        passed: false, preset: "indoor", threshold: 0.55, chromatic_r: 0, depth_confidence: 0,
        sensor_fusion_present: false, hardware_attested: false,
      },
    }, device.privateKey);
    const final = await app.inject({ method: "POST", url: API_ROUTES.sessionFinalize, payload: { manifest } });
    expect(final.statusCode).toBe(200);
    expect((await lookup(frames.slice(2))).json<SoftLookupResponse>().match).toMatchObject({
      session_id: session.session_id, offset_s: 2, video_match: 100, audio_match: 0,
      ledger: { root_hash: chain.rootHash },
    });
  } finally {
    await app.close();
  }
}, 30_000);
