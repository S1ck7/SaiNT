import { API_ROUTES, type WsError, type WsServerMessage } from "@hp/schema";
import type { FastifyInstance } from "fastify";
import { openLedger } from "../ledger";
import { isChunk, isManifest, isObject, isSessionInit } from "../ledgerProtocol";
import { registerCaptchaRoutes } from "./captcha";
import { registerSoftLookupRoutes } from "./lookupSoft";

type SessionParams = { Params: { sessionId: string } };

function wsError(reason: string, index: number | null = null): WsError {
  return { type: "error", index, reason };
}

const sessionInitSchema = {
  body: {
    type: "object",
    required: ["purpose", "capture_mode", "device_pub_key"],
    additionalProperties: false,
    properties: {
      purpose: { type: "string", enum: ["witness", "gate"] },
      capture_mode: { type: "string", enum: ["web_desktop", "web_mobile"] },
      device_pub_key: { type: "string", minLength: 1, maxLength: 128 },
      pq_pub_key: { type: "string", minLength: 1, maxLength: 4096 },
    },
  },
} as const;

const sessionIdParamsSchema = {
  params: {
    type: "object",
    required: ["sessionId"],
    properties: {
      sessionId: { type: "string", minLength: 1, maxLength: 128 },
    },
  },
} as const;

const finalizeSchema = {
  body: {
    type: "object",
    required: ["manifest"],
    additionalProperties: false,
    properties: {
      manifest: { type: "object" },
    },
  },
} as const;

export async function registerLedgerRoutes(
  app: FastifyInstance,
  { path, rateLimitMax }: { path: string; rateLimitMax?: number },
) {
  const ledger = openLedger(path);
  app.addHook("onClose", () => ledger.close());
  app.register(registerCaptchaRoutes, { ledger, rateLimitMax });
  app.register(registerSoftLookupRoutes, { lookup: ledger.lookupSoft, rateLimitMax });
  const perMinute = { rateLimit: { max: rateLimitMax ?? 60, timeWindow: "1 minute" } };

  app.post(
    API_ROUTES.sessionInit,
    {
      bodyLimit: 16 * 1024,
      schema: sessionInitSchema,
      config: { rateLimit: { max: rateLimitMax ?? 60, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      if (!isSessionInit(request.body)) {
        return reply.code(400).send({ error: "Invalid session init request" });
      }
      return ledger.init(request.body);
    },
  );

  app.get<SessionParams>(
    API_ROUTES.proof(":sessionId"),
    { schema: sessionIdParamsSchema, config: perMinute },
    (request, reply) => {
      const proof = ledger.proof(request.params.sessionId);
      if (!proof) return reply.code(404).send({ error: "Proof not found" });
      return proof;
    },
  );

  app.post(
    API_ROUTES.sessionFinalize,
    {
      bodyLimit: 2 * 1024 * 1024,
      schema: finalizeSchema,
      config: perMinute,
    },
    async (request, reply) => {
      if (!isObject(request.body) || !isManifest(request.body.manifest)) {
        return reply.code(400).send({ error: "Invalid proof manifest" });
      }

      const result = await ledger.finalize(request.body.manifest);
      if ("error" in result) return reply.code(result.status).send({ error: result.error });
      return result;
    },
  );

  app.get<SessionParams>(
    API_ROUTES.notarizeWs(":sessionId"),
    {
      websocket: true,
      schema: sessionIdParamsSchema,
      preValidation(request, reply, done) {
        if (ledger.findSession(request.params.sessionId)?.purpose !== "witness") {
          reply.code(404).send({ error: "Unknown witness session" });
          return;
        }
        done();
      },
    },
    (socket, request) => {
      const send = (result: WsServerMessage) => socket.send(JSON.stringify(result));
      socket.on("message", (data: Buffer, isBinary: boolean) => {
        if (isBinary) return send(wsError("Expected a JSON text frame"));

        let message: unknown;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return send(wsError("Malformed JSON"));
        }
        if (!isObject(message) || message.type !== "chunk" || !isChunk(message.chunk)) {
          return send(wsError("Invalid chunk message"));
        }

        try {
          const result = ledger.notarize(request.params.sessionId, message.chunk);
          send(typeof result === "string" ? wsError(result, message.chunk.index) : result);
        } catch (error) {
          request.log.error(error, "Unable to notarize chunk");
          socket.close(1011, "Unable to notarize chunk");
        }
      });
    },
  );
}
