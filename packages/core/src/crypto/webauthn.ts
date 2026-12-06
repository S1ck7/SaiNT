/*
 * WebAuthn / Passkey hardware co-signature verification (T14, pure WebCrypto — Chrome + Node 20+).
 *
 * Challenge formula (packages/schema/manifest.ts):
 *   challenge = SHA256(utf8(root_hash) || utf8(server_nonce))
 *
 * Supports:
 * - Public keys encoded as DER SPKI (from `AuthenticatorAttestationResponse.getPublicKey()`)
 *   OR raw CBOR COSE_Key (from `authenticatorData` attested credential data).
 * - Algorithms: ES256 (ECDSA P-256 + SHA-256, converting ASN.1 DER signatures to P1363),
 *   RS256 (RSASSA-PKCS1-v1_5 + SHA-256, common on Windows Hello TPM), and EdDSA (Ed25519).
 *
 * Verifier usage:
 *   const hardwareAttested = manifest.webauthn_attestation
 *     ? await verifyManifestWebAuthn(manifest)
 *     : false;
 *   const result = await verifyMp4Buffer(mp4Bytes, { ledgerMatch, hardwareAttested });
 */

import type { ProofManifest, WebAuthnAttestation } from "@hp/schema";
import { asBuffer, concatBytes, fromBase64, fromUtf8, sha256, toBase64, toHex, utf8 } from "../bytes";

export type WebAuthnAlgorithm = "ES256" | "RS256" | "EdDSA";

export interface WebAuthnVerifyOptions {
  /** If set, `clientDataJSON.origin` must match exactly. */
  expectedOrigin?: string;
  /** If set, `authenticatorData[0..32]` must equal `SHA256(utf8(expectedRpId))`. */
  expectedRpId?: string;
  /** If true, requires the UV (User Verified, 0x04) flag in addition to UP (0x01). */
  requireUserVerification?: boolean;
  /** Override public key (base64 SPKI or COSE) when `attestation.public_key` is omitted. */
  publicKeyOverride?: string;
}

export interface WebAuthnVerificationResult {
  valid: boolean;
  reason?: string;
  algorithm?: WebAuthnAlgorithm;
  userPresent: boolean;
  userVerified: boolean;
  signCount: number;
  rpIdHashHex?: string;
  origin?: string;
}

interface ParsedClientData {
  type?: unknown;
  challenge?: unknown;
  origin?: unknown;
}

interface ImportedWebAuthnKey {
  algorithm: WebAuthnAlgorithm;
  cryptoKey: CryptoKey;
}

const subtle = () => globalThis.crypto.subtle;

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  return fromBase64(padded);
}

/**
 * Computes the 32-byte WebAuthn challenge bound to a capture's `root_hash` and `server_nonce`:
 * `SHA256(utf8(root_hash) || utf8(server_nonce))`.
 */
export async function computeWebAuthnChallenge(
  rootHash: string,
  serverNonce: string,
): Promise<Uint8Array> {
  return sha256(concatBytes(utf8(rootHash), utf8(serverNonce)));
}

/**
 * Converts an ASN.1 DER-encoded ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`)
 * into IEEE P1363 raw `r || s` bytes required by WebCrypto `subtle.verify("ECDSA")`.
 * If `sig` is already `2 * coordBytes` bytes and does not begin with a valid DER sequence,
 * returns it unchanged.
 */
export function derEcdsaToP1363(sig: Uint8Array, coordBytes = 32): Uint8Array | null {
  if (sig.length === coordBytes * 2 && sig[0] !== 0x30) {
    return sig;
  }
  if (sig.length < 8 || sig[0] !== 0x30) return null;

  let offset = 1;
  let seqLen = sig[offset++]!;
  if (seqLen & 0x80) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes === 0 || lenBytes > 2 || offset + lenBytes > sig.length) return null;
    seqLen = 0;
    for (let i = 0; i < lenBytes; i++) {
      seqLen = (seqLen << 8) | sig[offset++]!;
    }
  }
  if (offset + seqLen !== sig.length) return null;

  const readInt = (): Uint8Array | null => {
    if (offset + 2 > sig.length || sig[offset++] !== 0x02) return null;
    const len = sig[offset++]!;
    if (len === 0 || offset + len > sig.length) return null;
    let slice = sig.subarray(offset, offset + len);
    offset += len;
    // Strip leading ASN.1 sign-extension zeros
    while (slice.length > 0 && slice[0] === 0x00) {
      slice = slice.subarray(1);
    }
    if (slice.length > coordBytes) return null;
    const out = new Uint8Array(coordBytes);
    out.set(slice, coordBytes - slice.length);
    return out;
  };

  const r = readInt();
  const s = readInt();
  if (!r || !s || offset !== sig.length) return null;
  return concatBytes(r, s);
}

// ---------------------------------------------------------------- minimal CBOR decoder for COSE_Key

type CborValue = number | string | Uint8Array | CborValue[] | Map<number | string, CborValue>;

function decodeCborItem(bytes: Uint8Array, start: number): { value: CborValue; next: number } {
  if (start >= bytes.length) throw new Error("Unexpected end of CBOR input");
  const initial = bytes[start]!;
  const major = initial >>> 5;
  const ai = initial & 0x1f;
  let pos = start + 1;

  const readUint = (): number => {
    if (ai < 24) return ai;
    if (ai === 24) {
      if (pos + 1 > bytes.length) throw new Error("Truncated CBOR uint8");
      return bytes[pos++]!;
    }
    if (ai === 25) {
      if (pos + 2 > bytes.length) throw new Error("Truncated CBOR uint16");
      const v = (bytes[pos]! << 8) | bytes[pos + 1]!;
      pos += 2;
      return v;
    }
    if (ai === 26) {
      if (pos + 4 > bytes.length) throw new Error("Truncated CBOR uint32");
      const dv = new DataView(bytes.buffer, bytes.byteOffset + pos, 4);
      pos += 4;
      return dv.getUint32(0, false);
    }
    throw new Error(`Unsupported CBOR additional info: ${ai}`);
  };

  if (major === 0) {
    return { value: readUint(), next: pos };
  }
  if (major === 1) {
    return { value: -1 - readUint(), next: pos };
  }
  if (major === 2) {
    const len = readUint();
    if (pos + len > bytes.length) throw new Error("Truncated CBOR byte string");
    return { value: bytes.subarray(pos, pos + len), next: pos + len };
  }
  if (major === 3) {
    const len = readUint();
    if (pos + len > bytes.length) throw new Error("Truncated CBOR text string");
    return { value: fromUtf8(bytes.subarray(pos, pos + len)), next: pos + len };
  }
  if (major === 4) {
    const len = readUint();
    const arr: CborValue[] = [];
    for (let i = 0; i < len; i++) {
      const item = decodeCborItem(bytes, pos);
      arr.push(item.value);
      pos = item.next;
    }
    return { value: arr, next: pos };
  }
  if (major === 5) {
    const len = readUint();
    const map = new Map<number | string, CborValue>();
    for (let i = 0; i < len; i++) {
      const k = decodeCborItem(bytes, pos);
      pos = k.next;
      const v = decodeCborItem(bytes, pos);
      pos = v.next;
      if (typeof k.value === "number" || typeof k.value === "string") {
        map.set(k.value, v.value);
      }
    }
    return { value: map, next: pos };
  }
  throw new Error(`Unsupported CBOR major type: ${major}`);
}

/**
 * Extracts raw COSE public key bytes from WebAuthn registration `authenticatorData`
 * (fallback when `AuthenticatorAttestationResponse.getPublicKey()` is unavailable).
 */
export function extractCoseKeyFromAuthenticatorData(authData: Uint8Array): Uint8Array | null {
  if (authData.length < 55) return null;
  const flags = authData[32]!;
  if ((flags & 0x40) === 0) return null; // AT (Attested Credential Data) flag not set
  const dv = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const credIdLen = dv.getUint16(53, false);
  const coseOffset = 55 + credIdLen;
  if (coseOffset >= authData.length) return null;
  try {
    const { next } = decodeCborItem(authData, coseOffset);
    return authData.subarray(coseOffset, next);
  } catch {
    return null;
  }
}

async function importCosePublicKey(coseBytes: Uint8Array): Promise<ImportedWebAuthnKey | null> {
  try {
    const { value } = decodeCborItem(coseBytes, 0);
    if (!(value instanceof Map)) return null;
    const kty = value.get(1);
    const alg = value.get(3);

    // EC2 P-256 (ES256, alg = -7)
    if (kty === 2 && (alg === -7 || alg === undefined)) {
      const crv = value.get(-1);
      const x = value.get(-2);
      const y = value.get(-3);
      if (crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array)) return null;
      const cryptoKey = await subtle().importKey(
        "jwk",
        { kty: "EC", crv: "P-256", x: toBase64Url(x), y: toBase64Url(y), ext: true },
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["verify"],
      );
      return { algorithm: "ES256", cryptoKey };
    }

    // RSA (RS256, alg = -257)
    if (kty === 3 && (alg === -257 || alg === undefined)) {
      const n = value.get(-1);
      const e = value.get(-2);
      if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array)) return null;
      const cryptoKey = await subtle().importKey(
        "jwk",
        { kty: "RSA", n: toBase64Url(n), e: toBase64Url(e), ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        true,
        ["verify"],
      );
      return { algorithm: "RS256", cryptoKey };
    }

    // OKP Ed25519 (EdDSA, alg = -8)
    if (kty === 1 && (alg === -8 || alg === undefined)) {
      const crv = value.get(-1);
      const x = value.get(-2);
      if (crv !== 6 || !(x instanceof Uint8Array) || x.length !== 32) return null;
      const cryptoKey = await subtle().importKey("raw", asBuffer(x), { name: "Ed25519" }, true, [
        "verify",
      ]);
      return { algorithm: "EdDSA", cryptoKey };
    }

    return null;
  } catch {
    return null;
  }
}

async function importSpkiPublicKey(spkiBytes: Uint8Array): Promise<ImportedWebAuthnKey | null> {
  // Try ES256 (P-256), then RS256 (Windows Hello TPM default), then Ed25519.
  const candidates: Array<{
    algorithm: WebAuthnAlgorithm;
    params: EcKeyImportParams | RsaHashedImportParams | { name: "Ed25519" };
  }> = [
    { algorithm: "ES256", params: { name: "ECDSA", namedCurve: "P-256" } },
    { algorithm: "RS256", params: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } },
    { algorithm: "EdDSA", params: { name: "Ed25519" } },
  ];

  for (const c of candidates) {
    try {
      const cryptoKey = await subtle().importKey("spki", asBuffer(spkiBytes), c.params, true, [
        "verify",
      ]);
      return { algorithm: c.algorithm, cryptoKey };
    } catch {
      // try next algorithm
    }
  }
  return null;
}

async function importWebAuthnPublicKey(publicKeyB64: string): Promise<ImportedWebAuthnKey | null> {
  let raw: Uint8Array;
  try {
    raw = fromBase64(publicKeyB64);
  } catch {
    return null;
  }
  if (raw.length === 0) return null;
  // SPKI DER starts with ASN.1 SEQUENCE (0x30); CBOR map starts with major type 5 (0xa0..0xbf)
  if (raw[0] === 0x30) {
    const spki = await importSpkiPublicKey(raw);
    if (spki) return spki;
  }
  const cose = await importCosePublicKey(raw);
  if (cose) return cose;
  return importSpkiPublicKey(raw);
}

/**
 * Verifies a WebAuthn assertion (`WebAuthnAttestation`) against `rootHash` and `serverNonce`.
 * Never throws; returns `{ valid: false, reason, ... }` on any cryptographic or structural failure.
 */
export async function verifyWebAuthnAttestation(
  attestation: WebAuthnAttestation,
  rootHash: string,
  serverNonce: string,
  opts: WebAuthnVerifyOptions = {},
): Promise<WebAuthnVerificationResult> {
  const fail = (
    reason: string,
    extra: Partial<WebAuthnVerificationResult> = {},
  ): WebAuthnVerificationResult => ({
    valid: false,
    reason,
    userPresent: false,
    userVerified: false,
    signCount: 0,
    ...extra,
  });

  if (
    !attestation ||
    typeof attestation.credential_id !== "string" ||
    typeof attestation.authenticator_data !== "string" ||
    typeof attestation.client_data_json !== "string" ||
    typeof attestation.signature !== "string"
  ) {
    return fail("Incomplete WebAuthn attestation fields");
  }

  let authData: Uint8Array;
  let clientDataBytes: Uint8Array;
  let signatureBytes: Uint8Array;
  try {
    authData = fromBase64(attestation.authenticator_data);
    clientDataBytes = fromBase64(attestation.client_data_json);
    signatureBytes = fromBase64(attestation.signature);
  } catch {
    return fail("Malformed base64 in WebAuthn attestation");
  }

  if (authData.length < 37) {
    return fail("authenticatorData shorter than 37 bytes");
  }

  const rpIdHash = authData.subarray(0, 32);
  const rpIdHashHex = toHex(rpIdHash);
  const flags = authData[32]!;
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const signCount = new DataView(authData.buffer, authData.byteOffset, authData.byteLength).getUint32(
    33,
    false,
  );
  const meta = { userPresent, userVerified, signCount, rpIdHashHex };

  if (!userPresent) {
    return fail("WebAuthn UP (User Present) flag is not set", meta);
  }
  if (opts.requireUserVerification && !userVerified) {
    return fail("WebAuthn UV (User Verified) flag is not set", meta);
  }

  if (opts.expectedRpId) {
    const expectedHash = toHex(await sha256(utf8(opts.expectedRpId)));
    if (rpIdHashHex !== expectedHash) {
      return fail("WebAuthn rpIdHash does not match expected RP ID", meta);
    }
  }

  let clientData: ParsedClientData;
  try {
    clientData = JSON.parse(fromUtf8(clientDataBytes)) as ParsedClientData;
  } catch {
    return fail("WebAuthn clientDataJSON is not valid UTF-8 JSON", meta);
  }

  const origin = typeof clientData.origin === "string" ? clientData.origin : undefined;
  const fullMeta = { ...meta, origin };

  if (clientData.type !== "webauthn.get") {
    return fail(`Unexpected WebAuthn clientData type: ${String(clientData.type)}`, fullMeta);
  }
  if (opts.expectedOrigin && origin !== opts.expectedOrigin) {
    return fail("WebAuthn origin does not match expected origin", fullMeta);
  }

  const expectedChallengeB64Url = toBase64Url(
    await computeWebAuthnChallenge(rootHash, serverNonce),
  );
  if (clientData.challenge !== expectedChallengeB64Url) {
    return fail("WebAuthn challenge does not match SHA256(root_hash || server_nonce)", fullMeta);
  }

  const pubKeyB64 = opts.publicKeyOverride ?? attestation.public_key;
  if (!pubKeyB64) {
    return fail("WebAuthn public_key is missing (cannot verify offline)", fullMeta);
  }

  const imported = await importWebAuthnPublicKey(pubKeyB64);
  if (!imported) {
    return fail("Unsupported or invalid WebAuthn public key (expected SPKI or COSE)", fullMeta);
  }

  const clientDataHash = await sha256(clientDataBytes);
  const signedData = concatBytes(authData, clientDataHash);

  let sigOk = false;
  try {
    if (imported.algorithm === "ES256") {
      const p1363 = derEcdsaToP1363(signatureBytes, 32);
      if (!p1363) {
        return fail("Invalid DER ECDSA signature in WebAuthn assertion", {
          ...fullMeta,
          algorithm: imported.algorithm,
        });
      }
      sigOk = await subtle().verify(
        { name: "ECDSA", hash: "SHA-256" },
        imported.cryptoKey,
        asBuffer(p1363),
        asBuffer(signedData),
      );
    } else if (imported.algorithm === "RS256") {
      sigOk = await subtle().verify(
        { name: "RSASSA-PKCS1-v1_5" },
        imported.cryptoKey,
        asBuffer(signatureBytes),
        asBuffer(signedData),
      );
    } else {
      sigOk = await subtle().verify(
        { name: "Ed25519" },
        imported.cryptoKey,
        asBuffer(signatureBytes),
        asBuffer(signedData),
      );
    }
  } catch {
    sigOk = false;
  }

  if (!sigOk) {
    return fail("WebAuthn hardware signature verification failed", {
      ...fullMeta,
      algorithm: imported.algorithm,
    });
  }

  return {
    valid: true,
    algorithm: imported.algorithm,
    userPresent,
    userVerified,
    signCount,
    rpIdHashHex,
    origin,
  };
}

/**
 * Convenience wrapper for the Verifier (`verifyPipeline.ts`) and Ledger (`ledger.ts`).
 * Returns `true` iff `manifest.webauthn_attestation` is present and cryptographically valid.
 */
export async function verifyManifestWebAuthn(
  manifest: Pick<ProofManifest, "root_hash" | "server_nonce" | "webauthn_attestation">,
  opts: WebAuthnVerifyOptions = {},
): Promise<boolean> {
  if (!manifest.webauthn_attestation) return false;
  const res = await verifyWebAuthnAttestation(
    manifest.webauthn_attestation,
    manifest.root_hash,
    manifest.server_nonce,
    opts,
  );
  return res.valid;
}
