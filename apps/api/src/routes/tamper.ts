/**
 * Fastify plugin for `POST /api/tamper/:attack` (T10 / packages/schema/api.ts).
 *
 * Registration in `apps/api/src/server.ts`:
 * ```ts
 * import { registerTamperRoutes } from "./routes/tamper";
 * app.register(registerTamperRoutes);
 * ```
 */

import { TAMPER_ATTACKS, type ApiError } from "@hp/schema";
import type { FastifyInstance } from "fastify";
import {
  SUPPORTED_TAMPER_ATTACKS,
  TamperInputError,
  applyTamperAttack,
  isSupportedTamperAttack,
} from "./tamperEngine";

const MAX_MP4_BYTES = 50 * 1024 * 1024; // 50 MB

type TamperParams = { Params: { attack: string } };

function apiError(error: string): ApiError {
  return { error };
}

export async function registerTamperRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser(
    ["application/octet-stream", "video/mp4"],
    { parseAs: "buffer", bodyLimit: MAX_MP4_BYTES },
    (_request, body, done) => {
      done(null, body);
    },
  );

  app.post<TamperParams>(
    "/api/tamper/:attack",
    {
      bodyLimit: MAX_MP4_BYTES,
      schema: {
        params: {
          type: "object",
          required: ["attack"],
          properties: { attack: { type: "string", minLength: 1, maxLength: 64 } },
        },
      },
    },
    async (request, reply) => {
      const { attack } = request.params;

      if (!isSupportedTamperAttack(attack)) {
        const known = TAMPER_ATTACKS.join(", ");
        const supported = SUPPORTED_TAMPER_ATTACKS.join(", ");
        return reply
          .code(400)
          .send(apiError(`Unsupported tamper attack '${attack}'. Supported: ${supported} (known: ${known})`));
      }

      const rawBody = request.body;
      const bodyBuffer =
        Buffer.isBuffer(rawBody)
          ? rawBody
          : rawBody instanceof Uint8Array
            ? Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
            : null;

      if (!bodyBuffer || bodyBuffer.byteLength === 0) {
        return reply
          .code(400)
          .send(apiError("Expected raw .mp4 bytes in request body (Content-Type: application/octet-stream)"));
      }

      try {
        const result = await applyTamperAttack(
          new Uint8Array(bodyBuffer.buffer, bodyBuffer.byteOffset, bodyBuffer.byteLength),
          attack,
        );

        reply
          .code(200)
          .header("content-type", "video/mp4")
          .header("x-tamper-affected-chunks", result.affectedChunks.join(","))
          .header("access-control-expose-headers", "X-Tamper-Affected-Chunks");

        return reply.send(Buffer.from(result.mp4.buffer, result.mp4.byteOffset, result.mp4.byteLength));
      } catch (err) {
        if (err instanceof TamperInputError) {
          return reply.code(400).send(apiError(err.message));
        }
        request.log.error(err, `Tamper attack '${attack}' failed`);
        // #3: Never expose FFmpeg stderr, file paths, or stack traces to clients.
        return reply
          .code(500)
          .send({ error: "Tamper processing failed", request_id: request.id });
      }
    },
  );
}

export {
  SUPPORTED_TAMPER_ATTACKS,
  TamperInputError,
  applyTamperAttack,
  isSupportedTamperAttack,
  type SupportedTamperAttack,
  type TamperResult,
} from "./tamperEngine";
