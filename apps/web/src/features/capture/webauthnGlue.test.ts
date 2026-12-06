import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { asBuffer, concatBytes, extractFragments, sha256, utf8, verifyManifestWebAuthn, verifyMp4Buffer } from "@hp/core";
import { toBase64Url } from "../../../../../packages/core/src/crypto/webauthn";
import { CaptureController, type CaptureState } from "./captureController";
import type { WebAuthnCoSignOptions } from "./webauthn";

const FIXTURE = new Uint8Array(
  readFileSync(new URL("../../../../../packages/core/test/fixtures/sample-webcodecs.mp4", import.meta.url)),
);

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

function p1363ToDer(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let t = b.subarray(i);
    if (t[0]! & 0x80) t = concatBytes(Uint8Array.of(0), t);
    return concatBytes(Uint8Array.of(0x02, t.length), t);
  };
  const r = int(raw.subarray(0, 32));
  const s = int(raw.subarray(32));
  return concatBytes(Uint8Array.of(0x30, r.length + s.length), r, s);
}

const ab = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);

/** Software ES256 platform authenticator (stands in for Windows Hello). */
async function fakeAuthenticator(cancel = false): Promise<WebAuthnCoSignOptions> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
  const rawId = Uint8Array.of(1, 2, 3, 4).buffer;
  const store = new Map<string, string>();
  return {
    rpId: "localhost",
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
    credentials: {
      create: (async () => ({ id: "c", type: "public-key", rawId, response: { getPublicKey: () => spki, getAuthenticatorData: () => new ArrayBuffer(0) } })) as never,
      get: (async (options?: CredentialRequestOptions) => {
        if (cancel) throw Object.assign(new Error("The operation either timed out or was not allowed."), { name: "NotAllowedError" });
        const pk = options!.publicKey!;
        const challenge = new Uint8Array(pk.challenge as ArrayBuffer);
        const clientData = utf8(JSON.stringify({ type: "webauthn.get", challenge: toBase64Url(challenge), origin: "http://localhost:5173" }));
        const authData = concatBytes(await sha256(utf8(pk.rpId ?? "localhost")), Uint8Array.of(0x05, 0, 0, 0, 1));
        const sig = new Uint8Array(
          await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, asBuffer(concatBytes(authData, await sha256(clientData)))),
        );
        return { id: "c", type: "public-key", rawId, response: { authenticatorData: ab(authData), clientDataJSON: ab(clientData), signature: ab(p1363ToDer(sig)) } };
      }) as never,
    },
  };
}

async function capture(webauthn: WebAuthnCoSignOptions | undefined) {
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("fetch failed"); // offline capture, no API needed
  });
  try {
    let state!: CaptureState;
    const ctl = new CaptureController((s) => (state = s), { maxMs: 60_000, webauthn });
    await ctl.start({} as MediaStream);
    await ctl.stop();
    expect(state.phase).toBe("done");
    return state;
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("T23 WebAuthn co-sign glue in CaptureController.seal()", () => {
  it("embeds a verifiable attestation and marks hardware_attested", async () => {
    const state = await capture(await fakeAuthenticator());
    const m = state.result!.manifest;
    expect(state.cosign).toBe("signed");
    expect(m.webauthn_attestation).toBeDefined();
    expect(m.liveness_summary.hardware_attested).toBe(true);
    expect(await verifyManifestWebAuthn(m, { expectedOrigin: "http://localhost:5173", expectedRpId: "localhost" })).toBe(true);
    // The attestation is covered by the Ed25519 signature and survives the file round trip.
    const v = await verifyMp4Buffer(state.result!.bytes, { hardwareAttested: await verifyManifestWebAuthn(m, { expectedRpId: "localhost" }) });
    expect(v.signature_valid && v.chain_valid).toBe(true);
    expect(v.hardware_attested).toBe(true);
  });

  it("a cancelled prompt skips cleanly: capture completes, no attestation, warning shown", async () => {
    const state = await capture(await fakeAuthenticator(true));
    expect(state.cosign).toBe("skipped");
    expect(state.result!.manifest.webauthn_attestation).toBeUndefined();
    expect(state.result!.manifest.liveness_summary.hardware_attested).toBe(false);
    expect(state.warnings.some((w) => w.startsWith("Hardware co-sign skipped"))).toBe(true);
    expect((await verifyMp4Buffer(state.result!.bytes)).signature_valid).toBe(true);
  });

  it("is off unless requested", async () => {
    const state = await capture(undefined);
    expect(state.cosign).toBeNull();
    expect(state.result!.manifest.webauthn_attestation).toBeUndefined();
  });
});
