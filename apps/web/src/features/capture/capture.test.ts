import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_ROUTES, type FlashStep, type ProofResponse } from "@hp/schema";
import { buildServer } from "../../../../api/src/server";
import { extractFragments, verifyMp4Buffer } from "./core";
import { NotarizeSocket, notarizeUrl, type NotarizeState } from "./api";
import { flashStatesIn, placeholderLiveness } from "./manifest";
import { getLastRecording, setLastRecording } from "./lastRecording";
import { CaptureController, type CaptureState } from "./captureController";

const FIXTURE = new Uint8Array(
  readFileSync(new URL("../../../../../packages/core/test/fixtures/sample-webcodecs.mp4", import.meta.url)),
);

// Media module stand-in: replays the real T03 WebCodecs fixture fragment by fragment on stop().
vi.mock("./media", () => ({
  startRecording: async (
    _stream: unknown,
    opts: { onFragment: (f: { index: number; start_ms: number; end_ms: number; bytes: Uint8Array }) => Promise<void> },
  ) => ({
    stop: async () => {
      for (const f of extractFragments(FIXTURE)) {
        await opts.onFragment({ index: f.index, start_ms: f.index * 2000, end_ms: f.index * 2000 + 2000, bytes: f.bytes });
      }
      return FIXTURE;
    },
  }),
}));

describe("liveness placeholders", () => {
  const schedule: FlashStep[] = [
    { polarity: "neutral", start_ms: 0, duration_ms: 1000 },
    { polarity: "left_red_right_cyan", start_ms: 1000, duration_ms: 600 },
    { polarity: "left_cyan_right_red", start_ms: 1600, duration_ms: 600 },
    { polarity: "left_red_right_cyan", start_ms: 2200, duration_ms: 600 },
  ];
  it("picks the flash steps overlapping a chunk", () => {
    expect(flashStatesIn(schedule, 0, 2000)).toEqual(["neutral", "left_red_right_cyan", "left_cyan_right_red"]);
    expect(flashStatesIn(schedule, 2000, 4000)).toEqual(["left_cyan_right_red", "left_red_right_cyan"]);
    const l = placeholderLiveness(schedule, 0, 2000);
    expect(l.left_cheek_rb_delta).toEqual([0, 0, 0]);
    expect(l.face_detected).toBe(false);
  });
});

describe("NotarizeSocket", () => {
  function fakeSocket() {
    const sock = {
      readyState: 0,
      sent: [] as string[],
      send(m: string) {
        this.sent.push(m);
      },
      close() {},
      onopen: null as ((e: Event) => unknown) | null,
      onmessage: null as ((e: MessageEvent) => unknown) | null,
      onerror: null as ((e: Event) => unknown) | null,
      onclose: null as ((e: CloseEvent) => unknown) | null,
    };
    return sock;
  }

  it("queues until open, maps receipts and errors per block, drains", async () => {
    const sock = fakeSocket();
    const updates: [number, NotarizeState["status"]][] = [];
    const ns = new NotarizeSocket("ws://x", (i, s) => updates.push([i, s.status]), () => {}, () => sock);
    const chunk = (index: number) => ({ index }) as never;
    ns.send(chunk(0));
    ns.send(chunk(1));
    expect(sock.sent).toHaveLength(0);
    sock.readyState = 1;
    sock.onopen!(new Event("open"));
    expect(sock.sent).toHaveLength(2);
    const drained = ns.drain(1000);
    sock.onmessage!({ data: JSON.stringify({ type: "receipt", index: 0, chain_hash: "a", received_at_iso: "t" }) } as MessageEvent);
    sock.onmessage!({ data: JSON.stringify({ type: "error", index: 1, reason: "bad prev_hash" }) } as MessageEvent);
    expect(await drained).toBe(0);
    expect(updates).toEqual([[0, "sent"], [1, "sent"], [0, "notarized"], [1, "rejected"]]);
  });

  it("builds ws/wss urls from the page origin", () => {
    expect(notarizeUrl("abc", { protocol: "http:", host: "localhost:5173" })).toBe("ws://localhost:5173/ws/notarize/abc");
    expect(notarizeUrl("abc", { protocol: "https:", host: "x.dev" })).toBe("wss://x.dev/ws/notarize/abc");
  });
});

describe("CaptureController end-to-end against the T07 ledger API", () => {
  let app: ReturnType<typeof buildServer>;
  let base: string;
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    app = buildServer();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    base = `http://127.0.0.1:${port}`;
    vi.stubGlobal("location", { protocol: "http:", host: `127.0.0.1:${port}` });
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => realFetch(base + url, init));
    setLastRecording(null);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  it("records, notarizes every block live, signs, embeds and finalizes", async () => {
    let state!: CaptureState;
    const ctl = new CaptureController((s) => (state = s), { maxMs: 60_000 });
    await ctl.start({} as MediaStream);
    expect(state.phase).toBe("recording");
    expect(state.online).toBe(true);
    await ctl.stop();

    expect(state.error).toBeNull();
    expect(state.phase).toBe("done");
    expect(state.warnings).toEqual([]);
    expect(state.blocks.map((b) => b.notarize)).toEqual(["notarized", "notarized", "notarized", "notarized"]);
    const result = state.result!;
    expect(result.ledger?.root_hash).toBe(result.manifest.root_hash);
    expect(getLastRecording()?.bytes).toBe(result.bytes);

    // The downloaded file verifies offline: neutral witness schedule verifies via signatures + chain.
    const v = await verifyMp4Buffer(result.bytes, { ledgerMatch: true });
    expect(v.signature_valid).toBe(true);
    expect(v.chain_valid).toBe(true);
    expect(v.chunks.every((c) => c.status === "valid")).toBe(true);
    expect(v.tier).toBe("verified_human_original");

    // The ledger saw the same chain live that ended up in the signed manifest.
    const proof = (await (await realFetch(base + API_ROUTES.proof(result.manifest.session_id))).json()) as ProofResponse;
    expect(proof.live_chunks_notarized).toBe(4);
    expect(proof.live_chain_matches_manifest).toBe(true);
  });

  it("falls back to offline capture when the API is down", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    let state!: CaptureState;
    const ctl = new CaptureController((s) => (state = s), { maxMs: 60_000 });
    await ctl.start({} as MediaStream);
    await ctl.stop();
    expect(state.phase).toBe("done");
    expect(state.online).toBe(false);
    expect(state.result!.ledger).toBeNull();
    expect(state.warnings[0]).toMatch(/Ledger offline/);
    const v = await verifyMp4Buffer(state.result!.bytes);
    expect(v.signature_valid && v.chain_valid).toBe(true);
  });
});
