import { describe, expect, it, vi } from "vitest";
import { asBuffer, concatBytes, sha256, utf8 } from "@hp/core";
import {
  toBase64Url,
  verifyWebAuthnAttestation,
} from "../../../../../packages/core/src/crypto/webauthn";
import { coSignWithWebAuthn, loadStoredPasskey } from "./webauthn";

function p1363ToDerEcdsa(raw: Uint8Array): Uint8Array {
  const encodeInt = (bytes: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0x00) i++;
    let trimmed = bytes.subarray(i);
    if (trimmed[0]! & 0x80) trimmed = concatBytes(new Uint8Array([0x00]), trimmed);
    return concatBytes(new Uint8Array([0x02, trimmed.length]), trimmed);
  };
  const rDer = encodeInt(raw.subarray(0, 32));
  const sDer = encodeInt(raw.subarray(32, 64));
  return concatBytes(new Uint8Array([0x30, rDer.length + sDer.length]), rDer, sDer);
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe("capture WebAuthn co-signer", () => {
  it("enrolls once, signs SHA256(root_hash || nonce), verifies offline, and reuses stored passkey", async () => {
    const pair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
    const credId = new Uint8Array([10, 20, 30, 40, 50, 60]).buffer;

    const createSpy = vi.fn(async () => ({
      id: "cred-1",
      type: "public-key",
      rawId: credId,
      response: {
        getPublicKey: () => spki,
        getAuthenticatorData: () => new ArrayBuffer(0),
      },
    }));

    const getSpy = vi.fn(async (options?: CredentialRequestOptions) => {
      const pk = options?.publicKey;
      if (!pk?.challenge) throw new Error("missing challenge");
      const challengeBytes =
        pk.challenge instanceof ArrayBuffer
          ? new Uint8Array(pk.challenge)
          : new Uint8Array(pk.challenge.buffer, pk.challenge.byteOffset, pk.challenge.byteLength);

      const clientData = utf8(
        JSON.stringify({
          type: "webauthn.get",
          challenge: toBase64Url(challengeBytes),
          origin: "http://localhost:5173",
        }),
      );
      const rpIdHash = await sha256(utf8(pk.rpId ?? "localhost"));
      const tail = new Uint8Array([0x05, 0, 0, 0, 1]);
      const authData = concatBytes(rpIdHash, tail);
      const signed = concatBytes(authData, await sha256(clientData));
      const rawSig = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, asBuffer(signed)),
      );
      const derSig = p1363ToDerEcdsa(rawSig);

      return {
        id: "cred-1",
        type: "public-key",
        rawId: credId,
        response: {
          authenticatorData: authData.buffer.slice(authData.byteOffset, authData.byteOffset + authData.byteLength),
          clientDataJSON: clientData.buffer.slice(clientData.byteOffset, clientData.byteOffset + clientData.byteLength),
          signature: derSig.buffer.slice(derSig.byteOffset, derSig.byteOffset + derSig.byteLength),
        },
      };
    });

    const storage = makeMemoryStorage();
    const credentials = {
      create: createSpy as unknown as CredentialsContainer["create"],
      get: getSpy as unknown as CredentialsContainer["get"],
    };

    const rootHash = "f".repeat(64);
    const nonce = "server-nonce-1";

    const first = await coSignWithWebAuthn(rootHash, nonce, {
      rpId: "localhost",
      storage,
      credentials,
      allowNonPlatform: true,
    });
    expect(first.status).toBe("signed");
    if (first.status !== "signed") throw new Error("expected signed");

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(loadStoredPasskey(storage)).not.toBeNull();

    const verified = await verifyWebAuthnAttestation(first.attestation, rootHash, nonce, {
      expectedRpId: "localhost",
      expectedOrigin: "http://localhost:5173",
    });
    expect(verified.valid).toBe(true);
    expect(verified.algorithm).toBe("ES256");

    // Second capture reuses stored credential without re-enrolling
    const second = await coSignWithWebAuthn("e".repeat(64), "server-nonce-2", {
      rpId: "localhost",
      storage,
      credentials,
      allowNonPlatform: true,
    });
    expect(second.status).toBe("signed");
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(2);
  });

  it("gracefully skips when authenticator is unavailable or user cancels", async () => {
    const storage = makeMemoryStorage();

    // Unavailable in Node environment (no navigator.credentials)
    const unavailable = await coSignWithWebAuthn("a".repeat(64), "nonce-1", { storage });
    expect(unavailable.status).toBe("skipped");

    // User dismisses Windows Hello prompt (NotAllowedError)
    const cancelledError = new Error("The operation either timed out or was not allowed.");
    cancelledError.name = "NotAllowedError";
    const cancelled = await coSignWithWebAuthn("a".repeat(64), "nonce-1", {
      storage,
      rpId: "localhost",
      allowNonPlatform: true,
      credentials: {
        create: vi.fn(async () => {
          throw cancelledError;
        }) as unknown as CredentialsContainer["create"],
        get: vi.fn() as unknown as CredentialsContainer["get"],
      },
    });
    expect(cancelled.status).toBe("skipped");
    if (cancelled.status === "skipped") {
      expect(cancelled.reason).toMatch(/cancelled/i);
    }
  });
});
