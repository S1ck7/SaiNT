import { API_ROUTES, type SoftLookupRequest, type SoftLookupResponse } from "@hp/schema";
import { isSoftHash, MAX_FINGERPRINT_SECONDS } from "@hp/core";
import type { FastifyInstance } from "fastify";
import { isObject } from "../ledgerProtocol";

function isSequence(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_FINGERPRINT_SECONDS &&
    value.every((hash) => hash === "" || isSoftHash(hash))
  );
}

function isLookupRequest(value: unknown): value is SoftLookupRequest {
  return (
    isObject(value) &&
    isSequence(value.face_dhashes) &&
    isSequence(value.frame_dhashes) &&
    isSequence(value.audio_fingerprints)
  );
}

const lookupSoftSchema = {
  body: {
    type: "object",
    required: ["face_dhashes", "frame_dhashes", "audio_fingerprints"],
    additionalProperties: false,
    properties: {
      face_dhashes: { type: "array", maxItems: MAX_FINGERPRINT_SECONDS, items: { type: "string", maxLength: 32 } },
      frame_dhashes: { type: "array", maxItems: MAX_FINGERPRINT_SECONDS, items: { type: "string", maxLength: 32 } },
      audio_fingerprints: { type: "array", maxItems: MAX_FINGERPRINT_SECONDS, items: { type: "string", maxLength: 32 } },
    },
  },
} as const;

export async function registerSoftLookupRoutes(
  app: FastifyInstance,
  { lookup, rateLimitMax }: { lookup: (request: SoftLookupRequest) => SoftLookupResponse; rateLimitMax?: number },
) {
  app.post(
    API_ROUTES.lookupSoft,
    {
      bodyLimit: 8192,
      schema: lookupSoftSchema,
      config: { rateLimit: { max: rateLimitMax ?? 60, timeWindow: "1 minute" } },
    },
    (request, reply) => {
      if (!isLookupRequest(request.body)) {
        return reply.code(400).send({ error: "Invalid fingerprint sequences" });
      }
      return lookup(request.body);
    },
  );
}
