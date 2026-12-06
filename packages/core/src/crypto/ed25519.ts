/*
 * Ed25519 via WebCrypto (Chrome 137+, Node 20+). Keys: base64 raw 32-byte public key.
 * Manifest signature = Ed25519 [+ ML-DSA-65, see pq.ts] over
 * utf8(canonicalJSON(manifest without `signature` and `pq_signature`)).
 */
import type { ProofManifest, UnsignedManifest } from "@hp/schema";
import { asBuffer, fromBase64, toBase64, utf8 } from "../bytes";
import { canonicalJSON } from "../canonicalJSON";
import { signHybrid, verifyHybrid, type HybridVerification, type PqKey } from "./pq";

const ALG = { name: "Ed25519" } as const;
const subtle = () => globalThis.crypto.subtle;

export interface DeviceKey {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeyB64: string; // goes into ProofManifest.device_pub_key
}

/** Fresh per-session key. The private key is non-extractable. */
export async function generateDeviceKey(): Promise<DeviceKey> {
  const pair = (await subtle().generateKey(ALG, false, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: pair.publicKey, publicKeyB64: toBase64(raw) };
}

export async function importPublicKey(publicKeyB64: string): Promise<CryptoKey> {
  const raw = fromBase64(publicKeyB64);
  if (raw.length !== 32) throw new TypeError("Ed25519 public key must be 32 bytes");
  return subtle().importKey("raw", asBuffer(raw), ALG, true, ["verify"]);
}

export async function signBytes(privateKey: CryptoKey, data: Uint8Array): Promise<string> {
  return toBase64(new Uint8Array(await subtle().sign(ALG, privateKey, asBuffer(data))));
}

/** Never throws: bad key / bad base64 / wrong length -> false. */
export async function verifyBytes(publicKeyB64: string, data: Uint8Array, signatureB64: string): Promise<boolean> {
  try {
    const key = await importPublicKey(publicKeyB64);
    const sig = fromBase64(signatureB64);
    if (sig.length !== 64) return false;
    return await subtle().verify(ALG, key, asBuffer(sig), asBuffer(data));
  } catch {
    return false;
  }
}

/** The exact bytes both signatures cover: manifest without `signature` and `pq_signature`. */
export function manifestSigningBytes(manifest: UnsignedManifest | ProofManifest): Uint8Array {
  const { signature: _s, pq_signature: _pq, ...unsigned } = manifest as ProofManifest;
  return utf8(canonicalJSON(unsigned));
}

/**
 * Signs a manifest. With `pq`, the signature is hybrid: `pq_pub_key` is set inside the signed
 * bytes, then Ed25519 + ML-DSA-65 both sign them. Without `pq`, classical-only (legacy files/tests).
 */
export async function signManifest(unsigned: UnsignedManifest, privateKey: CryptoKey, pq?: PqKey): Promise<ProofManifest> {
  const body: UnsignedManifest = pq ? { ...unsigned, pq_pub_key: pq.publicKeyB64 } : unsigned;
  const sig = await signHybrid(manifestSigningBytes(body), { ed25519: privateKey, pq });
  return { ...(body as ProofManifest), ...sig };
}

/** Full D-015 result: classical, pq (null for legacy classical-only), quantum_safe, valid. */
export async function verifyManifestSignatures(manifest: ProofManifest): Promise<HybridVerification> {
  return verifyHybrid(manifestSigningBytes(manifest), manifest, manifest);
}

/** policy as a boolean: Ed25519 valid AND (no pq_pub_key OR ML-DSA-65 valid). */
export async function verifyManifestSignature(manifest: ProofManifest): Promise<boolean> {
  return (await verifyManifestSignatures(manifest)).valid;
}
