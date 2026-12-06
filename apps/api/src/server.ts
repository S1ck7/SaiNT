import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import { API_ROUTES } from "@hp/schema";
import Fastify, { type FastifyError, type FastifyServerOptions } from "fastify";
import { registerDemoSiteRoutes } from "./routes/demoSite";
import { registerLedgerRoutes } from "./routes/ledger";
import { registerTamperRoutes } from "./routes/tamper";

export interface BuildServerOptions extends FastifyServerOptions {
  /** Override per-route rate limit max requests per minute (handy in tests). */
  rateLimitMax?: number;
}

export function buildServer(options: BuildServerOptions = {}, ledgerPath = ":memory:") {
  const production = process.env.NODE_ENV === "production";
  if (production && !process.env.JWT_SECRET?.trim()) {
    throw new Error("JWT_SECRET is required in production");
  }

  const { rateLimitMax, ...fastifyOptions } = options;
  const app = Fastify({ ...(production ? { trustProxy: "127.0.0.1" } : {}), ...fastifyOptions });

  app.register(rateLimit, {
    global: false,
    max: rateLimitMax ?? 60,
    timeWindow: "1 minute",
    errorResponseBuilder: (request, context) => ({
      statusCode: 429,
      error: `Rate limit exceeded. Retry in ${context.after}.`,
      request_id: request.id,
    }),
  });

  app.setErrorHandler((err: FastifyError, request, reply) => {
    const status = typeof err.statusCode === "number" ? err.statusCode : 500;
    if (status >= 500) {
      request.log.error(err, "Unhandled server error");
      return reply.code(500).send({ error: "Internal server error", request_id: request.id });
    }
    if (status === 413) {
      return reply.code(413).send({ error: "Request body too large", request_id: request.id });
    }
    if (status === 429) {
      return reply.code(429).send({ error: "Too many requests", request_id: request.id });
    }
    if (err.validation) {
      return reply.code(400).send({ error: "Invalid request payload", request_id: request.id });
    }
    return reply.code(status).send({ error: "Request rejected", request_id: request.id });
  });

  app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  app.get(API_ROUTES.health, { schema: { response: { 200: { type: "object", properties: { ok: { type: "boolean" } } } } } }, async () => ({ ok: true }));
  app.register(registerLedgerRoutes, { path: ledgerPath, rateLimitMax });
  app.register(registerDemoSiteRoutes, { rateLimitMax });
  if (!production) app.register(registerTamperRoutes);

  return app;
}
