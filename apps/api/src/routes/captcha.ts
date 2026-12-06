import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  API_ROUTES,
  GATE_CAPTURE_MS,
  GATE_TOKEN_TTL_S,
  type CaptchaVerifyResponse,
  type GateTokenClaims,
} from "@hp/schema";
import { canonicalJSON, utf8, verifyHybrid } from "@hp/core";
import {
  flashScheduleFromSeed,
  isMotionTelemetry,
  parseAcousticCheckMode,
  parseCheckMode,
  scoreLiveness,
  scoreMotion,
  verifyAcousticTelemetry,
} from "@hp/liveness";
import type { FastifyInstance } from "fastify";
import type { openLedger } from "../ledger";
import { isCaptchaVerify, isObject } from "../ledgerProtocol";

const GATE_SESSION_MAX_AGE_MS = 120_000;
const JWT_HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");

type SigningKey = string | Buffer;

function gateSigningKey(): SigningKey {
  const configured = process.env.JWT_SECRET || process.env.GATE_JWT_SECRET;
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") throw new Error("JWT_SECRET is required in production");
  return randomBytes(32);
}

function jwtSignature(signed: string, key: SigningKey) {
  return createHmac("sha256", key).update(signed).digest("base64url");
}

function issueToken(claims: GateTokenClaims, key: SigningKey) {
  const signed = JWT_HEADER + "." + Buffer.from(JSON.stringify(claims)).toString("base64url");
  return signed + "." + jwtSignature(signed, key);
}

function readToken(token: string, key: SigningKey, now: number): GateTokenClaims | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return;
  const [header, payload, signature] = parts;
  if (header !== JWT_HEADER || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return;

  const expected = jwtSignature(header + "." + payload, key);
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return;

  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return;
  }

  if (
    !isObject(claims) ||
    typeof claims.sub !== "string" ||
    claims.sub.length === 0 ||
    claims.human !== true ||
    typeof claims.r !== "number" ||
    claims.r < 0 ||
    claims.r > 1 ||
    typeof claims.iat !== "number" ||
    !Number.isSafeInteger(claims.iat) ||
    claims.iat > now ||
    typeof claims.exp !== "number" ||
    claims.exp !== claims.iat + GATE_TOKEN_TTL_S ||
    claims.exp <= now
  ) return;

  return { sub: claims.sub, human: true, r: claims.r, iat: claims.iat, exp: claims.exp };
}

const deny = (reason: string): CaptchaVerifyResponse => ({ ok: false, reason });

const captchaVerifySchema = {
  body: {
    type: "object",
    required: ["session_id", "liveness", "summary", "signature"],
    additionalProperties: false,
    properties: {
      session_id: { type: "string", minLength: 1, maxLength: 128 },
      liveness: { type: "object" },
      summary: { type: "object" },
      signature: { type: "string", minLength: 1, maxLength: 128 },
      pq_signature: { type: "string", minLength: 1, maxLength: 8192 },
      extensions: { type: "object" },
    },
  },
} as const;

export async function registerCaptchaRoutes(
  app: FastifyInstance,
  { ledger, rateLimitMax }: { ledger: ReturnType<typeof openLedger>; rateLimitMax?: number },
) {
  const key = gateSigningKey();

  app.post(
    API_ROUTES.captchaVerify,
    {
      bodyLimit: 64 * 1024,
      schema: captchaVerifySchema,
      config: { rateLimit: { max: rateLimitMax ?? 60, timeWindow: "1 minute" } },
    },
    async (request, reply): Promise<CaptchaVerifyResponse | void> => {
      reply.header("Cache-Control", "no-store");
      const rawBody = request.body;
      let bodyForBaseCheck = rawBody;
      let extensions: Record<string, unknown> | undefined;
      if (isObject(rawBody) && "extensions" in rawBody) {
        if (!isObject(rawBody.extensions)) {
          reply.code(400).send({ error: "Invalid gate verification request" });
          return;
        }
        extensions = rawBody.extensions;
        const { extensions: _ext, ...rest } = rawBody;
        bodyForBaseCheck = rest;
      }
      if (!isCaptchaVerify(bodyForBaseCheck)) {
        reply.code(400).send({ error: "Invalid gate verification request" });
        return;
      }

      const { signature, pq_signature, session_id, liveness, summary } = bodyForBaseCheck;
      const session = ledger.findSession(session_id);
      if (!session || session.purpose !== "gate") return deny("Unknown gate session");
      if (session.status !== "active") return deny("Gate session already used");
      const age = Date.now() - Date.parse(session.created_at_iso);
      if (age < 0 || age >= GATE_SESSION_MAX_AGE_MS) return deny("Gate session expired");

      // hybrid signature check: Ed25519 + (if pq_pub_key present at init) ML-DSA-65
      const unsignedPayload =
        extensions !== undefined
          ? { session_id, liveness, summary, extensions }
          : { session_id, liveness, summary };
      const signed = utf8(canonicalJSON(unsignedPayload));
      const hybrid = await verifyHybrid(
        signed,
        { device_pub_key: session.device_pub_key, pq_pub_key: session.pq_pub_key ?? undefined },
        { signature, pq_signature },
      );
      if (!hybrid.valid) return deny("Invalid device signature");

      // #1/#2: Recompute server flash schedule & score raw cheek deltas (ignore client r/passed)
      const schedule = flashScheduleFromSeed(session.challenge_seed, GATE_CAPTURE_MS);
      const schedulePolarities = schedule.map((step) => step.polarity);
      if (
        liveness.flash_states.length !== schedule.length ||
        liveness.left_cheek_rb_delta.length !== schedule.length ||
        liveness.right_cheek_rb_delta.length !== schedule.length ||
        !schedule.every((step, index) => step.polarity === liveness.flash_states[index])
      ) {
        return deny("Liveness telemetry does not match the gate flash schedule");
      }

      const recomputed = scoreLiveness(
        schedulePolarities,
        liveness.left_cheek_rb_delta,
        liveness.right_cheek_rb_delta,
        summary.preset,
      );
      // one structured line per verification (scores + per-check verdicts only; no images, no keys)
      // so a real face and the phone-to-phone spoof can be compared in the logs.
      const audit: Record<string, unknown> = {
        session_id,
        preset: summary.preset,
        face_detected: liveness.face_detected,
        liveness: {
          r: recomputed.r,
          deltaD: recomputed.deltaD,
          threshold: recomputed.threshold,
          activeSteps: recomputed.activeSteps,
          passed: recomputed.passed,
        },
      };
      const verdict = (outcome: string) => request.log.info({ ...audit, outcome }, "captcha verdict");
      if (!liveness.face_detected || !recomputed.passed) {
        verdict("denied: liveness");
        return deny("Liveness check failed");
      }

      // tilt check, rolled out per D-023: CHECK_MOTION = off | advisory (default) | enforce.
      // Advisory: measured + logged, never a reason to fail. Missing sensor/permission: always ignored.
      const motionMode = parseCheckMode(process.env.CHECK_MOTION);
      if (motionMode !== "off" && extensions && "motion" in extensions) {
        const motion = extensions.motion;
        if (!isMotionTelemetry(motion)) {
          request.log.info({ session_id, motion: "malformed", mode: motionMode }, "motion check");
          audit.motion = { mode: motionMode, verdict: "malformed" };
          if (motionMode === "enforce") {
            verdict("denied: motion");
            return deny("Liveness check failed");
          }
        } else {
          const motionScore = scoreMotion(motion);
          request.log.info({ session_id, motion: motionScore, mode: motionMode }, "motion check");
          audit.motion = { mode: motionMode, verdict: motionScore.verdict, passed: motionScore.passed, r: motionScore.r };
          if (motionMode === "enforce" && motionScore.considered && !motionScore.passed) {
            verdict("denied: motion");
            return deny("Liveness check failed");
          }
        }
      }

      // Acoustic room-loopback check behind CHECK_ACOUSTIC (off | advisory | enforce)
      const acousticMode = parseAcousticCheckMode(process.env.CHECK_ACOUSTIC);
      if (
        acousticMode !== "off" &&
        extensions &&
        "acoustic" in extensions &&
        extensions.acoustic !== undefined
      ) {
        const acousticCheck = verifyAcousticTelemetry(session.challenge_seed, extensions.acoustic);
        request.log.info(
          {
            session_id,
            acoustic_mode: acousticMode,
            acoustic_ok: acousticCheck.ok,
            matched_symbols: acousticCheck.matched_symbols,
            mean_score: acousticCheck.mean_score,
            delay_ms: acousticCheck.delay_ms,
            echo_energy: acousticCheck.echo_energy,
            echo_snr: acousticCheck.echo_snr,
            reason: acousticCheck.reason,
          },
          "Acoustic chime check evaluated",
        );
        audit.acoustic = { mode: acousticMode, ok: acousticCheck.ok, reason: acousticCheck.reason };
        if (acousticMode === "enforce" && !acousticCheck.ok) {
          verdict("denied: acoustic");
          return deny("Acoustic check failed");
        }
      }

      const now = Date.now();
      const iat = Math.floor(now / 1000);
      const claims: GateTokenClaims = {
        sub: session_id,
        human: true,
        r: recomputed.r,
        iat,
        exp: iat + GATE_TOKEN_TTL_S,
      };
      const token = issueToken(claims, key);
      const cutoff = new Date(now - GATE_SESSION_MAX_AGE_MS).toISOString();
      if (!ledger.consumeGateSession(session_id, cutoff, new Date(now).toISOString())) {
        verdict("denied: session reused");
        return deny("Gate session already used or expired");
      }

      verdict("passed");
      return { ok: true, token, expires_at_iso: new Date(claims.exp * 1000).toISOString(), claims };
    },
  );

  app.get(
    "/api/captcha/check",
    { bodyLimit: 1024, config: { rateLimit: { max: rateLimitMax ?? 120, timeWindow: "1 minute" } } },
    (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const bearer = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? "");
      const claims = bearer && readToken(bearer[1]!, key, Math.floor(Date.now() / 1000));
      if (!claims) {
        return reply
          .header("WWW-Authenticate", "Bearer")
          .code(401)
          .send({ error: "Invalid or expired gate token" });
      }
      return claims;
    },
  );
}
