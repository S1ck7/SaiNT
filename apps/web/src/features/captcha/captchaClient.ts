import {
  API_ROUTES,
  type CaptchaVerifyRequest,
  type CaptchaVerifyResponse,
  type SessionInitRequest,
  type SessionInitResponse,
} from "@hp/schema";
import { canonicalJSON, generatePqKey, signHybrid, utf8, type DeviceKey, type PqKey } from "@hp/core";
import type { AcousticTelemetry, PhotometricScoreDetail } from "@hp/liveness";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class CaptchaNetworkError extends Error {
  constructor(message = "Service unreachable") {
    super(message);
    this.name = "CaptchaNetworkError";
  }
}

export type CaptchaVerifyOutcome =
  | {
      readonly ok: true;
      readonly token: string;
      readonly expiresAtIso: string;
    }
  | {
      readonly ok: false;
      readonly kind: "failed" | "network";
    };

/** In-memory ephemeral PQ keys keyed by challenge id (never persisted). */
const ephemeralPqKeys = new Map<string, PqKey>();

export async function initCaptchaSession(
  publicKeyB64: string,
  fetcher: FetchLike = fetch,
): Promise<SessionInitResponse> {
  const pqKey = generatePqKey();
  const body: SessionInitRequest = {
    purpose: "gate",
    capture_mode: "web_desktop",
    device_pub_key: publicKeyB64,
    pq_pub_key: pqKey.publicKeyB64,
  };

  let response: Response;
  try {
    response = await fetcher(API_ROUTES.sessionInit, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new CaptchaNetworkError("Service unreachable");
  }

  if (response.status >= 500 || response.status === 0) {
    throw new CaptchaNetworkError("Service unreachable");
  }

  if (!response.ok) {
    throw new Error("Unable to start human check");
  }

  const session = (await response.json()) as SessionInitResponse;
  ephemeralPqKeys.set(session.session_id, pqKey);
  return session;
}

export function clearCaptchaKey(sessionId: string): void {
  ephemeralPqKeys.delete(sessionId);
}

export async function verifyCaptchaLiveness(params: {
  sessionId: string;
  detail: PhotometricScoreDetail;
  key: DeviceKey;
  /** Optional acoustic chime telemetry. Covered by both signatures. */
  acoustic?: AcousticTelemetry | null;
  /** Extra signed telemetry, e.g. `{ motion }`. Covered by both signatures. */
  extensions?: Record<string, unknown>;
  fetcher?: FetchLike;
}): Promise<CaptchaVerifyOutcome> {
  const fetcher = params.fetcher ?? fetch;
  const pqKey = ephemeralPqKeys.get(params.sessionId);
  ephemeralPqKeys.delete(params.sessionId);

  const base = {
    session_id: params.sessionId,
    liveness: params.detail.wholeWindow,
    summary: params.detail.summary,
  };
  const mergedExtensions: Record<string, unknown> = { ...(params.extensions ?? {}) };
  if (params.acoustic) {
    mergedExtensions.acoustic = params.acoustic;
  }
  const unsigned =
    Object.keys(mergedExtensions).length > 0 ? { ...base, extensions: mergedExtensions } : base;

  const sig = await signHybrid(utf8(canonicalJSON(unsigned)), {
    ed25519: params.key.privateKey,
    pq: pqKey,
  });
  const payload: CaptchaVerifyRequest & { extensions?: Record<string, unknown> } = {
    ...unsigned,
    ...sig,
  };

  try {
    const response = await fetcher(API_ROUTES.captchaVerify, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (response.status >= 500 || response.status === 0) {
      return { ok: false, kind: "network" };
    }
    if (!response.ok) {
      return { ok: false, kind: "failed" };
    }
    const result = (await response.json()) as CaptchaVerifyResponse;
    if (!result.ok) {
      return { ok: false, kind: "failed" };
    }
    return {
      ok: true,
      token: result.token,
      expiresAtIso: result.expires_at_iso,
    };
  } catch {
    return { ok: false, kind: "network" };
  }
}
