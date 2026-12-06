import type { FastifyReply, FastifyRequest } from "fastify";
import { safeEqual } from "../utils/security.js";

/** onRequest hook factory: requires `X-API-Key: <expected>` (or `Authorization: Bearer <expected>`). */
export function requireApiKey(expected: string) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers["x-api-key"];
    const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    const provided = (Array.isArray(header) ? header[0] : header) ?? bearer;
    if (!provided || !safeEqual(provided, expected)) {
      return reply.code(401).send({ success: false, error: "Unauthorized" });
    }
  };
}
