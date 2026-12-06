import { describe, expect, it } from "vitest";
import type { WebAuthnAttestation } from "@hp/schema";
import { asBuffer, concatBytes, sha256, toBase64, utf8 } from "../bytes";
import {
  computeWebAuthnChallenge,
  derEcdsaToP1363,
  extractCoseKeyFromAuthenticatorData,
  fromBase64Url,
  toBase64Url,
  verifyManifestWebAuthn,
  verifyWebAuthnAttestation,
} from "./webauthn";

/** Encodes a raw 64-byte IEEE P1363 ECDSA (r || s) signature into ASN.1 DER like WebAuthn authenticators. */
function p1363ToDerEcdsa(raw: Uint8Array): Uint8Array {
  const encodeInt = (bytes: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0x00) i++;
    let trimmed = bytes.subarray(i);
    if (trimmed[0]! & 0x80) {
      trimmed = concatBytes(new Uint8Array([0x00]), trimmed);
    }
    return concatBytes(new Uint8Array([0x02, trimmed.length]), trimmed);
  };
  const rDer = encodeInt(raw.subarray(0, 32));
  const sDer = encodeInt(raw.subarray(32, 64));
  return concatBytes(new Uint8Array([0x30, rDer.length + sDer.length]), rDer, sDer);
}

/** Encodes an EC2 P-256 public key JWK into a minimal CBOR COSE_Key map (kty=2, alg=-7, crv=1, x, y). */
function encodeCoseEc2P256(x: Uint8Array, y: Uint8Array): Uint8Array {
  const bstr = (b: Uint8Array) => concatBytes(new Uint8Array([0x58, b.length]), b);
  return concatBytes(
    new Uint8Array([0xa5]), // map(5)
    new Uint8Array([0x01, 0x02]), // 1 (kty): 2 (EC2)
    new Uint8Array([0x03, 0x26]), // 3 (alg): -7 (ES256)
    new Uint8Array([0x20, 0x01]), // -1 (crv): 1 (P-256)
    new Uint8Array([0x21]),
    bstr(x), // -2 (x)
    new Uint8Array([0x22]),
    bstr(y), // -3 (y)
  );
}

async function makeAuthData(rpId: string, flags = 0x05, signCount = 7): Promise<Uint8Array> {
  const rpIdHash = await sha256(utf8(rpId));
  const tail = new Uint8Array(5);
  tail[0] = flags;
  new DataView(tail.buffer).setUint32(1, signCount, false);
  return concatBytes(rpIdHash, tail);
}

async function createEs256Attestation(params: {
  rootHash: string;
  serverNonce: string;
  rpId?: string;
  origin?: string;
  flags?: number;
  useCoseKey?: boolean;
}): Promise<{ attestation: WebAuthnAttestation; spkiB64: string; coseB64: string }> {
  const rpId = params.rpId ?? "localhost";
  const origin = params.origin ?? "http://localhost:5173";
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const cose = encodeCoseEc2P256(fromBase64Url(jwk.x!), fromBase64Url(jwk.y!));

  const challenge = await computeWebAuthnChallenge(params.rootHash, params.serverNonce);
  const clientDataBytes = utf8(
    JSON.stringify({
      type: "webauthn.get",
      challenge: toBase64Url(challenge),
      origin,
      crossOrigin: false,
    }),
  );
  const authData = await makeAuthData(rpId, params.flags ?? 0x05, 42);
  const signedData = concatBytes(authData, await sha256(clientDataBytes));
  const rawSig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, asBuffer(signedData)),
  );
  const derSig = p1363ToDerEcdsa(rawSig);

  const spkiB64 = toBase64(spki);
  const coseB64 = toBase64(cose);
  return {
    spkiB64,
    coseB64,
    attestation: {
      credential_id: toBase64(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
      authenticator_data: toBase64(authData),
      client_data_json: toBase64(clientDataBytes),
      signature: toBase64(derSig),
      public_key: params.useCoseKey ? coseB64 : spkiB64,
    },
  };
}

describe("WebAuthn core verification", () => {
  const rootHash = "a".repeat(64);
  const serverNonce = "nonce-2080-xyz";

  it("verifies ES256 (DER signature) with SPKI and COSE public keys", async () => {
    const spkiCase = await createEs256Attestation({ rootHash, serverNonce, useCoseKey: false });
    const resSpki = await verifyWebAuthnAttestation(spkiCase.attestation, rootHash, serverNonce, {
      expectedOrigin: "http://localhost:5173",
      expectedRpId: "localhost",
      requireUserVerification: true,
    });
    expect(resSpki.valid).toBe(true);
    expect(resSpki.algorithm).toBe("ES256");
    expect(resSpki.userPresent).toBe(true);
    expect(resSpki.userVerified).toBe(true);
    expect(resSpki.signCount).toBe(42);

    const coseCase = await createEs256Attestation({ rootHash, serverNonce, useCoseKey: true });
    const resCose = await verifyWebAuthnAttestation(coseCase.attestation, rootHash, serverNonce);
    expect(resCose.valid).toBe(true);
    expect(resCose.algorithm).toBe("ES256");

    expect(
      await verifyManifestWebAuthn({
        root_hash: rootHash,
        server_nonce: serverNonce,
        webauthn_attestation: coseCase.attestation,
      }),
    ).toBe(true);
  });

  it("verifies RS256 (Windows Hello TPM default) with SPKI public key", async () => {
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;

    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const challenge = await computeWebAuthnChallenge(rootHash, serverNonce);
    const clientDataBytes = utf8(
      JSON.stringify({
        type: "webauthn.get",
        challenge: toBase64Url(challenge),
        origin: "http://localhost:5173",
      }),
    );
    const authData = await makeAuthData("localhost", 0x05, 1);
    const signedData = concatBytes(authData, await sha256(clientDataBytes));
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, pair.privateKey, asBuffer(signedData)),
    );

    const attestation: WebAuthnAttestation = {
      credential_id: toBase64(new Uint8Array([9, 8, 7, 6])),
      authenticator_data: toBase64(authData),
      client_data_json: toBase64(clientDataBytes),
      signature: toBase64(sig),
      public_key: toBase64(spki),
    };

    const res = await verifyWebAuthnAttestation(attestation, rootHash, serverNonce, {
      expectedRpId: "localhost",
    });
    expect(res.valid).toBe(true);
    expect(res.algorithm).toBe("RS256");
  });

  it("rejects wrong root_hash, wrong nonce, missing UP/UV flags, origin mismatch, and tampered signatures", async () => {
    const { attestation } = await createEs256Attestation({ rootHash, serverNonce });

    expect((await verifyWebAuthnAttestation(attestation, "b".repeat(64), serverNonce)).valid).toBe(false);
    expect((await verifyWebAuthnAttestation(attestation, rootHash, "other-nonce")).valid).toBe(false);
    expect(
      (await verifyWebAuthnAttestation(attestation, rootHash, serverNonce, { expectedOrigin: "https://evil.example" }))
        .valid,
    ).toBe(false);
    expect(
      (await verifyWebAuthnAttestation(attestation, rootHash, serverNonce, { expectedRpId: "evil.example" })).valid,
    ).toBe(false);

    // Flip a byte in signature
    const badSig = attestation.signature.slice(0, -4) + "AAAA";
    expect((await verifyWebAuthnAttestation({ ...attestation, signature: badSig }, rootHash, serverNonce)).valid).toBe(
      false,
    );

    // Missing UP flag
    const noUp = await createEs256Attestation({ rootHash, serverNonce, flags: 0x00 });
    expect((await verifyWebAuthnAttestation(noUp.attestation, rootHash, serverNonce)).valid).toBe(false);

    // UP set, UV unset when UV required
    const noUv = await createEs256Attestation({ rootHash, serverNonce, flags: 0x01 });
    expect((await verifyWebAuthnAttestation(noUv.attestation, rootHash, serverNonce)).valid).toBe(true);
    expect(
      (await verifyWebAuthnAttestation(noUv.attestation, rootHash, serverNonce, { requireUserVerification: true }))
        .valid,
    ).toBe(false);

    // Missing attestation on manifest -> false
    expect(await verifyManifestWebAuthn({ root_hash: rootHash, server_nonce: serverNonce })).toBe(false);
  });

  it("extracts COSE key from registration authenticatorData and converts DER ECDSA cleanly", async () => {
    const raw = new Uint8Array(64);
    raw.fill(0x80); // forces leading 0x00 ASN.1 sign byte on both r and s
    const der = p1363ToDerEcdsa(raw);
    expect(derEcdsaToP1363(der, 32)).toEqual(raw);

    const x = new Uint8Array(32).fill(0x11);
    const y = new Uint8Array(32).fill(0x22);
    const cose = encodeCoseEc2P256(x, y);
    const credId = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
    const header = await makeAuthData("localhost", 0x45, 0); // UP | UV | AT
    const aaguid = new Uint8Array(16);
    const credLen = new Uint8Array([0, credId.length]);
    const regAuthData = concatBytes(header, aaguid, credLen, credId, cose);

    expect(extractCoseKeyFromAuthenticatorData(regAuthData)).toEqual(cose);
  });
});
