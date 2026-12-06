import Fastify from "fastify";
import { ZodError } from "zod";
import { logger } from "./lib/logger.js";
import { adminRoutes } from "./routes/admin.js";
import { healthRoutes } from "./routes/health.js";
import { integrationRoutes } from "./routes/integration.js";
import { webhookRoutes } from "./routes/webhook.js";

export function buildApp() {
  const app = Fastify({
    loggerInstance: logger,
    bodyLimit: 5 * 1024 * 1024,
    trustProxy: true, // Railway / Render / ALB sit in front
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ success: false, error: err.issues });
    }
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, "Unhandled error");
    return reply.code(status).send({ success: false, error: status >= 500 ? "Internal Server Error" : err.message });
  });

  // Each plugin is encapsulated, so auth hooks and the webhook's raw-body parser stay scoped.
  app.register(healthRoutes);
  app.register(webhookRoutes);
  app.register(integrationRoutes);
  app.register(adminRoutes);
  return app;
}
