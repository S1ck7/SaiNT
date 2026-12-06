/*
 * Capture-side client for the ledger API (frozen contract: packages/schema/api.ts).
 */
import {
  API_ROUTES,
  type ApiError,
  type ChunkProof,
  type FinalizeResponse,
  type ProofManifest,
  type SessionInitRequest,
  type SessionInitResponse,
  type WsReceipt,
  type WsServerMessage,
} from "@hp/schema";

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as (T & Partial<ApiError>) | null;
  if (!res.ok) throw new Error(json?.error ?? `${url} -> HTTP ${res.status}`);
  if (json === null) throw new Error(`${url} -> empty response`);
  return json;
}

export function initSession(req: SessionInitRequest): Promise<SessionInitResponse> {
  return postJson<SessionInitResponse>(API_ROUTES.sessionInit, req);
}

export function finalizeSession(manifest: ProofManifest): Promise<FinalizeResponse> {
  return postJson<FinalizeResponse>(API_ROUTES.sessionFinalize, { manifest });
}

export function notarizeUrl(sessionId: string, loc: Pick<Location, "protocol" | "host"> = location): string {
  return `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}${API_ROUTES.notarizeWs(sessionId)}`;
}

export type NotarizeState =
  | { status: "sent" }
  | { status: "notarized"; receipt: WsReceipt }
  | { status: "rejected"; reason: string };

type WsLike = Pick<WebSocket, "send" | "close" | "readyState"> & {
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
  onclose: ((ev: CloseEvent) => unknown) | null;
};

/**
 * Streams ChunkProofs to WS /ws/notarize/:id. Chunks sent before the socket opens are queued.
 * Never blocks recording: send() is fire-and-forget, drain() waits for outstanding receipts.
 */
export class NotarizeSocket {
  private readonly ws: WsLike;
  private readonly queue: string[] = [];
  private readonly pending = new Set<number>();
  private drainWaiters: (() => void)[] = [];
  private closed = false;

  constructor(
    url: string,
    private readonly onUpdate: (index: number, state: NotarizeState) => void,
    private readonly onConnectionError: (reason: string) => void,
    createSocket: (url: string) => WsLike = (u) => new WebSocket(u),
  ) {
    this.ws = createSocket(url);
    this.ws.onopen = () => {
      for (const msg of this.queue.splice(0)) this.ws.send(msg);
    };
    this.ws.onmessage = (ev) => this.handle(ev.data);
    this.ws.onerror = () => this.fail("notarization socket error");
    this.ws.onclose = () => {
      if (!this.closed) this.fail("notarization socket closed");
    };
  }

  send(chunk: ChunkProof): void {
    this.pending.add(chunk.index);
    this.onUpdate(chunk.index, { status: "sent" });
    const msg = JSON.stringify({ type: "chunk", chunk });
    if (this.ws.readyState === 1) this.ws.send(msg);
    else this.queue.push(msg);
  }

  get outstanding(): number {
    return this.pending.size;
  }

  /** Resolves once every sent chunk has a receipt/error, or after timeoutMs. Returns how many are still outstanding. */
  async drain(timeoutMs: number): Promise<number> {
    if (this.pending.size === 0) return 0;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.drainWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    return this.pending.size;
  }

  close(): void {
    this.closed = true;
    this.ws.close();
  }

  private settle(index: number, state: NotarizeState) {
    this.pending.delete(index);
    this.onUpdate(index, state);
    if (this.pending.size === 0) for (const w of this.drainWaiters.splice(0)) w();
  }

  private fail(reason: string) {
    this.closed = true;
    this.onConnectionError(reason);
    for (const index of [...this.pending]) this.settle(index, { status: "rejected", reason });
  }

  private handle(data: unknown) {
    let msg: WsServerMessage;
    try {
      msg = JSON.parse(String(data)) as WsServerMessage;
    } catch {
      return;
    }
    if (msg.type === "receipt") this.settle(msg.index, { status: "notarized", receipt: msg });
    else if (msg.index !== null) this.settle(msg.index, { status: "rejected", reason: msg.reason });
    else this.onConnectionError(msg.reason);
  }
}
