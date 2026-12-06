/*
 * Browser WebAuthn / Passkey (Windows Hello, TouchID, hardware security key) co-signer.
 *
 * Signs `SHA256(utf8(root_hash) || utf8(server_nonce))` on stop and embeds the
 * `WebAuthnAttestation` (including SPKI/COSE `public_key` for offline verification)
 * into `ProofManifest.webauthn_attestation`.
 *
 * Graceful degradation: if WebAuthn or a platform authenticator is unavailable,
 * or the user cancels the biometric/PIN prompt, `coSignWithWebAuthn()` resolves
 * cleanly to `{ status: "skipped", reason }` without interrupting capture.
 *
 * Wiring into `CaptureController.seal()` (`captureController.ts`, 3 lines):
 *   const hw = await coSignWithWebAuthn(chain.rootHash, s.server_nonce);
 *   const livenessSummary = { ...(await this.liveness.summary()), hardware_attested: hw.status === "signed" };
 *   if (hw.status === "signed") unsigned.webauthn_attestation = hw.attestation;
 */

import type { WebAuthnAttestation } from "@hp/schema";
import { asBuffer, fromBase64, toBase64 } from "@hp/core";
import {
  computeWebAuthnChallenge,
  extractCoseKeyFromAuthenticatorData,
} from "@hp/core";

const STORAGE_KEY = "hp2080.webauthn.credential.v1";
const RP_NAME = "Humanity Protocol 2080";
const DEFAULT_TIMEOUT_MS = 30_000;

export interface StoredPasskey {
  credentialIdB64: string;
  publicKeyB64: string; // DER SPKI (preferred) or COSE_Key base64
  rpId: string;
  createdAtIso: string;
}

export type WebAuthnCoSignResult =
  | { status: "signed"; attestation: WebAuthnAttestation }
  | { status: "skipped"; reason: string };

export interface WebAuthnCoSignOptions {
  /** Relying Party ID. Defaults to `window.location.hostname`. */
  rpId?: string;
  /** Prompt timeout in ms. Defaults to 30000. */
  timeoutMs?: number;
  /** If false, skips automatic enrollment when no stored credential exists. Defaults to true. */
  autoEnroll?: boolean;
  /** Optional custom storage (defaults to `window.localStorage`). */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** Optional custom credentials container (for tests). */
  credentials?: Pick<CredentialsContainer, "create" | "get">;
  /** Skip checking `isUserVerifyingPlatformAuthenticatorAvailable` (e.g. for external USB keys or tests). */
  allowNonPlatform?: boolean;
}

function defaultStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function defaultRpId(): string {
  if (typeof window !== "undefined" && window.location?.hostname) {
    return window.location.hostname;
  }
  return "localhost";
}

export function loadStoredPasskey(
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): StoredPasskey | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPasskey>;
    if (
      typeof parsed.credentialIdB64 === "string" &&
      typeof parsed.publicKeyB64 === "string" &&
      typeof parsed.rpId === "string"
    ) {
      return {
        credentialIdB64: parsed.credentialIdB64,
        publicKeyB64: parsed.publicKeyB64,
        rpId: parsed.rpId,
        createdAtIso: typeof parsed.createdAtIso === "string" ? parsed.createdAtIso : "",
      };
    }
  } catch {
    // ignore corrupt storage
  }
  return null;
}

export function clearStoredPasskey(
  storage: Pick<Storage, "removeItem"> | null = defaultStorage(),
): void {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

function saveStoredPasskey(
  passkey: StoredPasskey,
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(passkey));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Checks whether WebAuthn and a platform authenticator (Windows Hello / TouchID)
 * are available in the current browser context. Never throws.
 */
export async function isWebAuthnAvailable(): Promise<boolean> {
  if (
    typeof window === "undefined" ||
    typeof navigator === "undefined" ||
    typeof navigator.credentials?.create !== "function" ||
    typeof navigator.credentials?.get !== "function" ||
    typeof PublicKeyCredential === "undefined"
  ) {
    return false;
  }
  try {
    if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === "function") {
      return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    }
    return true;
  } catch {
    return false;
  }
}

function extractPublicKeyB64FromAttestation(
  response: AuthenticatorAttestationResponse,
): string | null {
  // Chrome 90+ returns DER SubjectPublicKeyInfo directly via getPublicKey()
  if (typeof response.getPublicKey === "function") {
    const spki = response.getPublicKey();
    if (spki && spki.byteLength > 0) {
      return toBase64(new Uint8Array(spki));
    }
  }
  // Fallback: extract raw COSE_Key from authenticatorData
  if (typeof response.getAuthenticatorData === "function") {
    const authData = response.getAuthenticatorData();
    if (authData && authData.byteLength > 0) {
      const cose = extractCoseKeyFromAuthenticatorData(new Uint8Array(authData));
      if (cose) return toBase64(cose);
    }
  }
  return null;
}

/**
 * Enrolls a platform passkey (Windows Hello / TouchID) for Humanity Protocol 2080
 * and stores its credential ID + public key in `localStorage`.
 */
export async function enrollHardwarePasskey(
  opts: Pick<WebAuthnCoSignOptions, "rpId" | "timeoutMs" | "storage" | "credentials" | "allowNonPlatform"> = {},
): Promise<StoredPasskey> {
  const credentials = opts.credentials ?? navigator.credentials;
  const rpId = opts.rpId ?? defaultRpId();
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = crypto.getRandomValues(new Uint8Array(16));

  const created = (await credentials.create({
    publicKey: {
      challenge: asBuffer(challenge),
      rp: { name: RP_NAME, id: rpId },
      user: {
        id: asBuffer(userId),
        name: "humanity-2080-witness",
        displayName: "Humanity 2080 Witness Device",
      },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 }, // ES256 (P-256)
        { type: "public-key", alg: -257 }, // RS256 (Windows Hello TPM)
      ],
      authenticatorSelection: {
        ...(opts.allowNonPlatform ? {} : { authenticatorAttachment: "platform" as const }),
        userVerification: "preferred",
        residentKey: "preferred",
      },
      attestation: "none",
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    },
  })) as PublicKeyCredential | null;

  if (!created) {
    throw new Error("Hardware passkey registration returned null");
  }

  const response = created.response as AuthenticatorAttestationResponse;
  const publicKeyB64 = extractPublicKeyB64FromAttestation(response);
  if (!publicKeyB64) {
    throw new Error("Authenticator did not expose a verifiable public key");
  }

  const passkey: StoredPasskey = {
    credentialIdB64: toBase64(new Uint8Array(created.rawId)),
    publicKeyB64,
    rpId,
    createdAtIso: new Date().toISOString(),
  };

  saveStoredPasskey(passkey, opts.storage ?? defaultStorage());
  return passkey;
}

/**
 * Prompts Windows Hello / Passkey to co-sign `SHA256(utf8(rootHash) || utf8(serverNonce))`.
 * Never throws: gracefully returns `{ status: "skipped", reason }` when hardware
 * authentication is unavailable, unsupported, or dismissed by the user.
 */
export async function coSignWithWebAuthn(
  rootHash: string,
  serverNonce: string,
  opts: WebAuthnCoSignOptions = {},
): Promise<WebAuthnCoSignResult> {
  const credentials =
    opts.credentials ?? (typeof navigator !== "undefined" ? navigator.credentials : undefined);
  if (!credentials || typeof credentials.get !== "function") {
    return { status: "skipped", reason: "WebAuthn API is not available in this browser" };
  }

  if (!opts.allowNonPlatform && !opts.credentials) {
    const available = await isWebAuthnAvailable();
    if (!available) {
      return {
        status: "skipped",
        reason: "No platform hardware authenticator (Windows Hello / TouchID) detected",
      };
    }
  }

  const storage = opts.storage ?? defaultStorage();
  const rpId = opts.rpId ?? defaultRpId();
  let passkey = loadStoredPasskey(storage);

  // If stored passkey was created on a different hostname/RP ID, re-enroll cleanly
  if (passkey && passkey.rpId !== rpId) {
    passkey = null;
  }

  if (!passkey) {
    if (opts.autoEnroll === false) {
      return { status: "skipped", reason: "No hardware passkey enrolled on this device" };
    }
    try {
      passkey = await enrollHardwarePasskey({
        rpId,
        timeoutMs: opts.timeoutMs,
        storage: storage ?? undefined,
        credentials,
        allowNonPlatform: opts.allowNonPlatform,
      });
    } catch (err) {
      return {
        status: "skipped",
        reason: describeWebAuthnSkip("Passkey setup skipped", err),
      };
    }
  }

  try {
    const challenge = await computeWebAuthnChallenge(rootHash, serverNonce);
    const credIdBytes = fromBase64(passkey.credentialIdB64);

    const assertion = (await credentials.get({
      publicKey: {
        challenge: asBuffer(challenge),
        rpId,
        allowCredentials: [{ type: "public-key", id: asBuffer(credIdBytes) }],
        userVerification: "preferred",
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      },
    })) as PublicKeyCredential | null;

    if (!assertion) {
      return { status: "skipped", reason: "Hardware co-sign prompt returned no assertion" };
    }

    const resp = assertion.response as AuthenticatorAssertionResponse;
    const attestation: WebAuthnAttestation = {
      credential_id: toBase64(new Uint8Array(assertion.rawId)),
      authenticator_data: toBase64(new Uint8Array(resp.authenticatorData)),
      client_data_json: toBase64(new Uint8Array(resp.clientDataJSON)),
      signature: toBase64(new Uint8Array(resp.signature)),
      public_key: passkey.publicKeyB64,
    };

    return { status: "signed", attestation };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "InvalidStateError" || name === "UnknownError") {
      clearStoredPasskey(storage);
    }
    return {
      status: "skipped",
      reason: describeWebAuthnSkip("Hardware co-sign skipped", err),
    };
  }
}

function describeWebAuthnSkip(prefix: string, err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "NotAllowedError" || err.name === "AbortError") {
      return `${prefix}: cancelled or timed out`;
    }
    if (err.name === "NotSupportedError" || err.name === "SecurityError") {
      return `${prefix}: authenticator unavailable in this context`;
    }
    return `${prefix}: ${err.message}`;
  }
  return prefix;
}
