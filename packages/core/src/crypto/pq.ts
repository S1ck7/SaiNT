/*
 * Hybrid post-quantum signatures: Ed25519 (WebCrypto) + ML-DSA-65 (NIST FIPS 204,
 * @noble/post-quantum, pure TS) over the SAME bytes. All PQ code lives in this file.
 *
 *   const pq = generatePqKey();                                   // per session
 *   const { signature, pq_signature } = await signHybrid(bytes, { ed25519: key.privateKey, pq });
 *   const r = await verifyHybrid(bytes, { device_pub_key, pq_pub_key }, { signature, pq_signature });
 *   r.valid  // Ed25519 ok AND (no pq_pub_key OR ML-DSA ok)   <- D-015 policy
 *   r.quantum_safe // ML-DSA present and valid
 *
 * Sizes (ML-DSA-65): public key 1952 B, signature 3309 B (base64 ~2.6 KB / ~4.4 KB).
 */
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { fromBase64, toBase64 } from "../bytes";
import { signBytes, verifyBytes } from "./ed25519";

export const PQ_PUBLIC_KEY_BYTES = 1952;
export const PQ_SIGNATURE_BYTES = 3309;

export interface PqKey {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyB64: string; // goes into pq_pub_key
}

/** Fresh ML-DSA-65 key pair (seed from crypto.getRandomValues unless given, for tests). */
export function generatePqKey(seed?: Uint8Array): PqKey {
  const { publicKey, secretKey } = ml_dsa65.keygen(seed ?? crypto.getRandomValues(new Uint8Array(32)));
  return { publicKey, secretKey, publicKeyB64: toBase64(publicKey) };
}

export function pqSign(secretKey: Uint8Array, data: Uint8Array): string {
  return toBase64(ml_dsa65.sign(data, secretKey));
}

/** Never throws: bad base64 / wrong sizes / bad signature -> false. */
export function pqVerify(publicKeyB64: string, data: Uint8Array, signatureB64: string): boolean {
  try {
    const pub = fromBase64(publicKeyB64);
    const sig = fromBase64(signatureB64);
    if (pub.length !== PQ_PUBLIC_KEY_BYTES || sig.length !== PQ_SIGNATURE_BYTES) return false;
    return ml_dsa65.verify(sig, data, pub);
  } catch {
    return false;
  }
}

export interface HybridSigningKeys {
  ed25519: CryptoKey;
  pq?: PqKey; // omitted -> classical-only (legacy)
}

export interface HybridSignature {
  signature: string; // Ed25519, base64
  pq_signature?: string; // ML-DSA-65, base64
}

export async function signHybrid(data: Uint8Array, keys: HybridSigningKeys): Promise<HybridSignature> {
  const signature = await signBytes(keys.ed25519, data);
  return keys.pq ? { signature, pq_signature: pqSign(keys.pq.secretKey, data) } : { signature };
}

export interface HybridPublicKeys {
  device_pub_key: string;
  pq_pub_key?: string;
}

export interface HybridVerification {
  classical: boolean; // Ed25519 valid
  pq: boolean | null; // ML-DSA valid; null when no pq_pub_key (legacy, classical-only)
  quantum_safe: boolean; // pq === true
  valid: boolean; // D-015 policy: classical AND (pq_pub_key absent OR pq valid)
}

export async function verifyHybrid(
  data: Uint8Array,
  keys: HybridPublicKeys,
  sig: { signature: string; pq_signature?: string },
): Promise<HybridVerification> {
  const classical =
    typeof keys.device_pub_key === "string" && typeof sig.signature === "string"
      ? await verifyBytes(keys.device_pub_key, data, sig.signature)
      : false;
  const hasPqKey = typeof keys.pq_pub_key === "string" && keys.pq_pub_key.length > 0;
  const pq = hasPqKey
    ? typeof sig.pq_signature === "string" && pqVerify(keys.pq_pub_key!, data, sig.pq_signature)
    : null;
  return { classical, pq, quantum_safe: pq === true, valid: classical && pq !== false };
}
