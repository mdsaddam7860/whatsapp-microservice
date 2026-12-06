import type { FastifyInstance } from "fastify";
import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { processWebhook, type WebhookPayload } from "../services/inbound.js";
import { safeEqual, verifyMetaSignature } from "../utils/security.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export async function webhookRoutes(app: FastifyInstance) {
  // Meta signs the exact bytes it sends, so keep the raw buffer for HMAC verification.
  // Encapsulated: only affects routes registered in this plugin.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    req.rawBody = body as Buffer;
    try {
      done(null, JSON.parse((body as Buffer).toString("utf8")));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // Subscription handshake
  app.get<{ Querystring: Record<string, string | undefined> }>("/webhook", async (req, reply) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];
    if (mode === "subscribe" && token && challenge && safeEqual(token, env.WHATSAPP_WEBHOOK_VERIFY_TOKEN)) {
      return reply.code(200).type("text/plain").send(challenge);
    }
    return reply.code(403).send("Forbidden");
  });

  app.post("/webhook", async (req, reply) => {
    const sig = req.headers["x-hub-signature-256"];
    const header = Array.isArray(sig) ? sig[0] : sig;
    if (!req.rawBody || !verifyMetaSignature(req.rawBody, header, env.WHATSAPP_APP_SECRET)) {
      logger.warn({ ip: req.ip }, "Webhook rejected: bad signature");
      return reply.code(401).send({ success: false });
    }
    // Per-item failures are logged inside; always 200 so Meta doesn't hammer us with retries.
    await processWebhook(req.body as WebhookPayload);
    return { success: true };
  });
}
