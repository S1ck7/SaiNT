import type { GateTokenClaims } from "@hp/schema";
import type { FastifyInstance } from "fastify";

export interface DemoSignupRequest {
  name: string;
  email: string;
  password: string;
  captcha_token: string;
}

export interface DemoSignupResponse {
  ok: true;
  account: {
    name: string;
    email: string;
    created_at_iso: string;
  };
}

const MAX_REDEEMED_TOKENS = 1_000;

const demoSignupSchema = {
  body: {
    type: "object",
    required: ["name", "email", "password", "captcha_token"],
    additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      email: { type: "string", minLength: 3, maxLength: 254 },
      password: { type: "string", minLength: 8, maxLength: 128 },
      captcha_token: { type: "string", minLength: 10, maxLength: 2048 },
    },
  },
} as const;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function registerDemoSiteRoutes(
  app: FastifyInstance,
  opts: { rateLimitMax?: number } = {},
) {
  const redeemedSubs = new Set<string>();

  app.post<{ Body: DemoSignupRequest }>(
    "/api/demo/signup",
    {
      bodyLimit: 8 * 1024,
      schema: demoSignupSchema,
      config: { rateLimit: { max: opts.rateLimitMax ?? 30, timeWindow: "1 minute" } },
    },
    async (request, reply): Promise<DemoSignupResponse | void> => {
      reply.header("Cache-Control", "no-store");

      const name = request.body.name.trim();
      const email = request.body.email.trim().toLowerCase();
      const password = request.body.password;
      const captchaToken = request.body.captcha_token.trim();

      if (!name) {
        reply.code(400).send({ error: "Please enter your name." });
        return;
      }
      if (!EMAIL_RE.test(email)) {
        reply.code(400).send({ error: "Please enter a valid email address." });
        return;
      }
      if (password.length < 8) {
        reply.code(400).send({ error: "Password must be at least 8 characters." });
        return;
      }

      // Server-side verification reusing /api/captcha/check in-process (never trusts the browser)
      const check = await app.inject({
        method: "GET",
        url: "/api/captcha/check",
        remoteAddress: request.ip, // rate-limit the real client, not one shared in-process bucket
        headers: { authorization: `Bearer ${captchaToken}` },
      });

      if (check.statusCode !== 200) {
        reply.code(401).send({ error: "Verification expired" });
        return;
      }

      let claims: GateTokenClaims;
      try {
        claims = check.json<GateTokenClaims>();
      } catch {
        reply.code(401).send({ error: "Verification expired" });
        return;
      }

      if (claims.human !== true || redeemedSubs.has(claims.sub)) {
        reply.code(401).send({ error: "Verification expired" });
        return;
      }

      if (redeemedSubs.size >= MAX_REDEEMED_TOKENS) {
        const oldest = redeemedSubs.values().next().value;
        if (oldest !== undefined) redeemedSubs.delete(oldest);
      }
      redeemedSubs.add(claims.sub);

      return {
        ok: true,
        account: {
          name,
          email,
          created_at_iso: new Date().toISOString(),
        },
      };
    },
  );
}
