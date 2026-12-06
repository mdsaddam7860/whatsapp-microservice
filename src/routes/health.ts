import type { FastifyInstance } from "fastify";
import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";

export async function healthRoutes(app: FastifyInstance) {
  app.get("/health", async (_req, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { status: "ok", db: true, cronEnabled: env.CRON_ENABLED };
    } catch {
      return reply.code(503).send({ status: "degraded", db: false });
    }
  });
}
