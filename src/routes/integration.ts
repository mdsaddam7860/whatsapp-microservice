import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { enabledServiceTypes, env, TOTAL_MESSAGES } from "../config/env.js";
import { requireApiKey } from "../lib/auth.js";
import { prisma } from "../lib/prisma.js";
import { importBodySchema, importLeads } from "../services/importer.js";
import type { Lead } from "../generated/prisma/client.js";
import { SERVICES } from "../templates/definitions.js";
import { sendManualReply } from "../services/chat.js";
import { trackBatch, runBatchSend } from "../services/sender.js";
import { optOutLead, STOP_DRIP_REASONS } from "../services/optout.js";

const MAX_IMPORT = 1000;

export function statusDto(l: Lead) {
  return {
    placeId: l.placeId,
    sentMessageNumber: l.sentMessageNumber,
    totalMessages: TOTAL_MESSAGES,
    serviceType: l.serviceType,
    isInterested: l.isInterested,
    optedOut: !l.isInterested,
    awaitingHumanReply: l.awaitingHumanReply,
    sequenceComplete: l.sentMessageNumber >= TOTAL_MESSAGES,
    unreachable: l.isUnreachable,
    hasWhatsAppPhone: !!l.phone,
    lastSentAt: l.lastSentAt,
    lastInboundAt: l.lastInboundAt,
    lastError: l.lastError,
  };
}

export async function integrationRoutes(app: FastifyInstance) {
  app.addHook("onRequest", requireApiKey(env.LEAD_GENERATOR_API_KEY));

  // Called by LeadAdmin PRO when the user clicks "Save Filtered to CRM (N)".
  app.post("/api/integration/import", async (req, reply) => {
    const body = importBodySchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ success: false, error: "Body must be an array of leads or { leads: [...] }" });
    }
    if (body.data.length === 0) return { success: true, count: 0, created: 0, skippedExisting: 0, invalid: [] };
    if (body.data.length > MAX_IMPORT) {
      return reply.code(413).send({ success: false, error: `Max ${MAX_IMPORT} leads per request; split the batch` });
    }
    return importLeads(body.data);
  });

  // Send the next drip message to ONLY the selected leads ("Send to selected" in the CRM).
  // Returns 202 immediately; progress and results land on the RunReport (GET /admin/runs).
  const sendBatchBody = z.object({
    placeIds: z.array(z.string().min(1)).min(1).max(500),
    bypassCooldown: z.boolean().default(false),
  });
  app.post("/api/integration/send-batch", async (req, reply) => {
    const body = sendBatchBody.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ success: false, error: "Expected { placeIds: string[] (1-500), bypassCooldown?: boolean }" });
    }
    const placeIds = [...new Set(body.data.placeIds)];
    const report = await prisma.runReport.create({ data: { trigger: "BATCH_API", eligible: placeIds.length } });
    reply.code(202).send({ accepted: true, runReportId: report.id, count: placeIds.length });
    trackBatch(runBatchSend(report.id, placeIds, { bypassCooldown: body.data.bypassCooldown }));
    return reply;
  });

  // Conversation history for one lead (oldest first). `before` pages backwards.
  const chatQuery = z.object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    before: z.coerce.date().optional(),
  });
  app.get<{ Params: { placeId: string } }>("/api/integration/chat/:placeId", async (req, reply) => {
    const q = chatQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ success: false, error: q.error.issues });
    const { placeId } = req.params;
    if (!(await prisma.lead.findUnique({ where: { placeId }, select: { placeId: true } }))) {
      return reply.code(404).send({ success: false, error: "Lead not found" });
    }
    const rows = await prisma.chatMessage.findMany({
      where: { placeId, ...(q.data.before ? { createdAt: { lt: q.data.before } } : {}) },
      orderBy: { createdAt: "desc" },
      take: q.data.limit,
    });
    return { success: true, placeId, messages: rows.reverse() };
  });

  // Manual reply from the team. Only works inside the 24h window the lead opened by messaging us.
  app.post<{ Params: { placeId: string } }>("/api/integration/chat/:placeId/reply", async (req, reply) => {
    const body = z.object({ text: z.string().trim().min(1).max(4096) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: "Expected { text: string (1-4096 chars) }" });
    const result = await sendManualReply(req.params.placeId, body.data.text);
    if (!result.ok) return reply.code(result.status).send({ success: false, error: result.error });
    return { success: true, wamid: result.wamid };
  });

  app.get("/api/integration/services", async () => ({
    success: true,
    templatePrefix: env.TEMPLATE_PREFIX,
    totalMessages: TOTAL_MESSAGES,
    services: Object.entries(SERVICES).filter(([key]) => enabledServiceTypes.has(key as never)).map(([key, v]) => ({ key, slug: v.slug, label: v.label })),
  }));

  // Single-lead status for the "WA Status" badge.
  app.get<{ Params: { placeId: string } }>("/api/integration/status/:placeId", async (req, reply) => {
    const lead = await prisma.lead.findUnique({ where: { placeId: req.params.placeId } });
    if (!lead) return reply.code(404).send({ success: false, error: "Lead not found" });
    return { success: true, ...statusDto(lead) };
  });

  // Batch variant so the UI can badge a whole filtered list with one request.
  app.post("/api/integration/status/batch", async (req, reply) => {
    const body = z.object({ placeIds: z.array(z.string().min(1)).min(1).max(500) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: "Expected { placeIds: string[] } (max 500)" });
    const leads = await prisma.lead.findMany({ where: { placeId: { in: body.data.placeIds } } });
    return { success: true, statuses: leads.map(statusDto) };
  });

  // Stop automated drip for a lead (called by LeadAdmin PRO when a lead applies, books a call, or onboards).
  const stopLeadBody = z.object({
    reason: z.enum(STOP_DRIP_REASONS).default("ONBOARDED"),
    syncBack: z.boolean().default(false),
  });
  app.post<{ Params: { placeId: string } }>("/api/integration/leads/:placeId/stop", async (req, reply) => {
    const body = stopLeadBody.safeParse(req.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ success: false, error: body.error.issues });
    }
    const { placeId } = req.params;
    const existing = await prisma.lead.findUnique({ where: { placeId }, select: { placeId: true } });
    if (!existing) {
      return reply.code(404).send({ success: false, error: "Lead not found" });
    }
    const changed = await optOutLead(placeId, body.data.reason, { notify: body.data.syncBack });
    return {
      success: true,
      placeId,
      isInterested: false,
      reason: body.data.reason,
      alreadyStopped: !changed,
    };
  });
}