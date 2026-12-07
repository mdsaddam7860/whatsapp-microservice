import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../config/env.js";
import { requireApiKey } from "../lib/auth.js";
import { prisma, Prisma } from "../lib/prisma.js";
import { optOutLead, STOP_DRIP_REASONS } from "../services/optout.js";
import { isDripRunning, runDailyDrip, sendNextMessage } from "../services/sender.js";
import { getMaskedConfig, updateConfig } from "../services/runtimeConfig.js";

const boolish = z.enum(["true", "false"]).transform((v) => v === "true");

const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  q: z.string().trim().min(1).optional(),
  leadType: z.string().optional(),
  awaitingHumanReply: boolish.optional(),
  includeInactive: boolish.default(false),
});

const patchBody = z
  .object({
    isInterested: z.literal(false).optional(), // manual opt-out only; re-enabling is intentionally not allowed
    awaitingHumanReply: z.boolean().optional(), // team clears the flag after following up
    reason: z.enum(STOP_DRIP_REASONS).optional(), // optional archive reason when stopping drip
  })
  .refine((b) => b.isInterested !== undefined || b.awaitingHumanReply !== undefined, {
    message: "Provide isInterested:false and/or awaitingHumanReply",
  });

const configBody = z
  .object({
    accessToken: z.string().min(10).optional(),
    phoneNumberId: z.string().regex(/^\d+$/).optional(),
    wabaId: z.string().regex(/^\d+$/).optional(),
    graphVersion: z.string().regex(/^v\d+\.\d+$/).optional(),
    templateLanguage: z.string().min(2).max(10).optional(),
    sendingEnabled: z.boolean().optional(),
    webhookUrl: z.union([z.url(), z.literal("")]).optional(),
    webhookSecret: z.string().min(16).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: "Provide at least one field" });

export async function adminRoutes(app: FastifyInstance) {
  app.addHook("onRequest", requireApiKey(env.ADMIN_API_KEY));

  // Runtime config pushed from the CRM. Secrets are never returned in clear text.
  app.get("/admin/config", async () => ({ success: true, config: await getMaskedConfig() }));
  app.put("/admin/config", async (req, reply) => {
    const body = configBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.issues });
    await updateConfig(body.data);
    return { success: true, config: await getMaskedConfig() };
  });

  app.get("/admin/leads", async (req, reply) => {
    const q = listQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ success: false, error: q.error.issues });
    const { page, pageSize, q: search, leadType, awaitingHumanReply, includeInactive } = q.data;

    const where: Prisma.LeadWhereInput = {
      ...(includeInactive ? {} : { isInterested: true, archivedAt: null }),
      ...(leadType ? { leadType } : {}),
      ...(awaitingHumanReply !== undefined ? { awaitingHumanReply } : {}),
      ...(search
        ? {
          OR: [
            { name: { contains: search, mode: "insensitive" } },
            { phone: { contains: search } },
            { placeId: search },
          ],
        }
        : {}),
    };
    const [total, data] = await Promise.all([
      prisma.lead.count({ where }),
      prisma.lead.findMany({
        where,
        orderBy: [{ awaitingHumanReply: "desc" }, { updatedAt: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    return { success: true, page, pageSize, total, totalPages: Math.ceil(total / pageSize), data };
  });

  // Manual override: sends the next message now, ignoring the 24h gap.
  app.post<{ Params: { placeId: string } }>("/admin/leads/:placeId/send-next", async (req, reply) => {
    const body = z.object({ releaseAmbiguous: z.boolean().optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.issues });

    const outcome = await sendNextMessage(req.params.placeId, {
      force: true,
      releaseAmbiguous: body.data.releaseAmbiguous ?? false,
    });
    if (outcome.status === "SENT") return { success: true, ...outcome };
    if (outcome.status === "SKIPPED") {
      return reply.code(outcome.reason === "NOT_FOUND" ? 404 : 409).send({ success: false, ...outcome });
    }
    return reply.code(502).send({ success: false, ...outcome });
  });

  app.patch<{ Params: { placeId: string } }>("/admin/leads/:placeId", async (req, reply) => {
    const body = patchBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.issues });

    const { placeId } = req.params;
    if (!(await prisma.lead.findUnique({ where: { placeId }, select: { placeId: true } }))) {
      return reply.code(404).send({ success: false, error: "Lead not found" });
    }
    if (body.data.isInterested === false) await optOutLead(placeId, body.data.reason ?? "ADMIN");
    if (body.data.awaitingHumanReply !== undefined && body.data.isInterested === undefined) {
      await prisma.lead.update({ where: { placeId }, data: { awaitingHumanReply: body.data.awaitingHumanReply } });
    }
    return { success: true, lead: await prisma.lead.findUnique({ where: { placeId } }) };
  });

  // Trigger the daily batch on demand (same logic as the cron).
  app.post("/admin/run", async (_req, reply) => {
    if (isDripRunning()) return reply.code(409).send({ success: false, error: "A run is already in progress" });
    void runDailyDrip("MANUAL");
    return reply.code(202).send({ success: true, message: "Run started; see GET /admin/runs" });
  });

  app.get("/admin/runs", async () => ({
    success: true,
    data: await prisma.runReport.findMany({ orderBy: { startedAt: "desc" }, take: 20 }),
  }));
}