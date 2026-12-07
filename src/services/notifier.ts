import { createHmac } from "node:crypto";
import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { getConfig } from "./runtimeConfig.js";

export type LeadEvent =
  | "MESSAGE_SENT"
  | "OPTED_OUT"
  | "SEQUENCE_COMPLETE"
  | "FAILED"
  | "REPLIED" // lead sent a non-STOP message, awaitingHumanReply=true
  | "HUMAN_REPLY_NEEDED" // lead tapped "Get Service Details": auto-reply sent, a human should follow up
  | "MESSAGE_DELIVERED"
  | "MESSAGE_READ";

export interface LeadSnapshot {
  placeId: string;
  sentMessageNumber: number;
  isInterested: boolean;
  awaitingHumanReply: boolean;
  serviceType?: string | null;
}

export interface EventExtra {
  messageNumber?: number;
  waMessageId?: string;
  reason?: string;
  detail?: string;
}

const inflight = new Set<Promise<void>>();

/** Fire-and-forget status push to LeadAdmin PRO. Never throws, never blocks the caller. */
export function notifyLeadGenerator(event: LeadEvent, lead: LeadSnapshot, extra: EventExtra = {}): void {
  const p = deliver(event, lead, extra).finally(() => inflight.delete(p));
  inflight.add(p);
}

/** Wait for in-flight notifications (used on graceful shutdown). */
export async function flushNotifications(): Promise<void> {
  await Promise.allSettled([...inflight]);
}

async function deliver(event: LeadEvent, lead: LeadSnapshot, extra: EventExtra): Promise<void> {
  const cfg = await getConfig();
  if (!cfg.webhookUrl) return;
  const payload = {
    placeId: lead.placeId,
    event,
    sentMessageNumber: lead.sentMessageNumber,
    isInterested: lead.isInterested,
    awaitingHumanReply: lead.awaitingHumanReply,
    serviceType: lead.serviceType ?? null,
    ...extra,
    timestamp: new Date().toISOString(),
  };
  // Serialise once: retries re-send identical bytes (same timestamp), so receivers can de-duplicate.
  const rawBody = JSON.stringify(payload);
  const signature = cfg.webhookSecret
    ? `sha256=${createHmac("sha256", cfg.webhookSecret).update(rawBody).digest("hex")}`
    : undefined;
  const delays = [0, 1_000, 5_000]; // 3 attempts
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt]) await new Promise((r) => setTimeout(r, delays[attempt]));
    try {
      const res = await fetch(cfg.webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": env.LEAD_GENERATOR_API_KEY,
          ...(signature ? { "X-Webhook-Signature": signature } : {}),
        },
        body: rawBody,
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) return;
      // 4xx (except 408/429) won't succeed on retry.
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        logger.warn({ event, placeId: lead.placeId, status: res.status }, "Status sync rejected");
        return;
      }
      logger.warn({ event, placeId: lead.placeId, status: res.status, attempt }, "Status sync failed");
    } catch (err) {
      logger.warn({ event, placeId: lead.placeId, attempt, err: (err as Error).message }, "Status sync error");
    }
  }
  logger.error({ event, placeId: lead.placeId }, "Status sync gave up; LeadAdmin can reconcile via GET /api/integration/status");
}