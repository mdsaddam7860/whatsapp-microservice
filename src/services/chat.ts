import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { prisma, Prisma } from "../lib/prisma.js";
import { sendWhatsAppText, WhatsAppError } from "./whatsapp.js";

export type ChatDirection = "INBOUND" | "OUTBOUND";
export type ChatMessageType = "TEXT" | "BUTTON" | "TEMPLATE";

/** WhatsApp's customer-service window: free-form messages are allowed for 24h after the lead's last message. */
export const SERVICE_WINDOW_MS = 24 * 3_600_000;

/**
 * Persists one chat line. Best-effort: a logging failure must never break a send or a webhook,
 * and a duplicate wamid (Meta redelivery) is silently ignored. Returns true if a row was written.
 */
export async function recordChat(m: {
  placeId: string;
  direction: ChatDirection;
  messageType: ChatMessageType;
  body: string;
  wamid?: string | null;
}): Promise<boolean> {
  try {
    await prisma.chatMessage.create({
      data: { placeId: m.placeId, direction: m.direction, messageType: m.messageType, body: m.body, wamid: m.wamid ?? null },
    });
    return true;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return false;
    logger.error({ placeId: m.placeId, wamid: m.wamid, err: (err as Error).message }, "Failed to persist chat message");
    return false;
  }
}

/** The auto-reply text. The purchase URL is always present, even if the configured message omits it. */
export function serviceDetailsText(): string {
  const msg = env.SERVICE_DETAILS_MESSAGE.trim();
  return msg.includes(env.SERVICE_PURCHASE_URL) ? msg : `${msg}\n\n${env.SERVICE_PURCHASE_URL}`;
}

export type ManualReplyResult =
  | { ok: true; wamid: string }
  | { ok: false; status: 404 | 409 | 502; error: string };

/** Free-form reply from the team. Requires an open 24h window and a lead that hasn't opted out. */
export async function sendManualReply(placeId: string, text: string): Promise<ManualReplyResult> {
  const lead = await prisma.lead.findUnique({ where: { placeId } });
  if (!lead) return { ok: false, status: 404, error: "Lead not found" };
  if (!lead.isInterested || lead.archivedAt) return { ok: false, status: 409, error: "Lead has opted out; messaging is not allowed" };
  if (!lead.phone) return { ok: false, status: 409, error: "Lead has no WhatsApp-capable phone" };
  if (!lead.lastInboundAt || Date.now() - lead.lastInboundAt.getTime() > SERVICE_WINDOW_MS) {
    return { ok: false, status: 409, error: "The 24-hour customer service window is closed; the lead must message first" };
  }
  try {
    const wamid = await sendWhatsAppText({ toE164: lead.phone, text, previewUrl: true });
    await recordChat({ placeId, direction: "OUTBOUND", messageType: "TEXT", body: text, wamid });

    await prisma.lead.update({
      where: { placeId },
      data: { aiPaused: true, awaitingHumanReply: false },
    });


    return { ok: true, wamid };
  } catch (err) {
    const msg = err instanceof WhatsAppError ? err.message : (err as Error).message;
    logger.warn({ placeId, err: msg }, "Manual reply failed");
    return { ok: false, status: 502, error: msg };
  }
}
