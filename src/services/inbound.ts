import { env, normalizeText, stopKeywords } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { prisma, Prisma } from "../lib/prisma.js";
import { BUTTON_PAYLOAD, DETAILS_BUTTON_PAYLOAD } from "../templates/definitions.js";
import { waIdToE164 } from "../utils/phone.js";
import { scheduleAiReply } from "./aiResponder.js";
import { recordChat, serviceDetailsText, type ChatMessageType } from "./chat.js";
import { notifyLeadGenerator } from "./notifier.js";
import { optOutByPhone } from "./optout.js";
import { notifyTeamOnWhatsApp } from "./teamNotifier.js";
import { sendWhatsAppText } from "./whatsapp.js";

// --- Meta webhook payload (only the parts we use) --------------------------

const DETAILS_TRIGGERS = new Set([
  normalizeText(DETAILS_BUTTON_PAYLOAD), // "GET SERVICE DETAILS"
  normalizeText("View Our Services"),
]);

interface WaMessage {
  id: string;
  from: string;
  type: string;
  timestamp?: string;
  text?: { body?: string };
  button?: { payload?: string; text?: string };
  interactive?: { button_reply?: { id?: string; title?: string }; list_reply?: { id?: string; title?: string } };
}
interface WaStatus {
  id: string;
  status: "sent" | "delivered" | "read" | "failed" | string;
  recipient_id?: string;
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[];
}
export interface WebhookPayload {
  object?: string;
  entry?: { changes?: { field?: string; value?: { messages?: WaMessage[]; statuses?: WaStatus[] } }[] }[];
}

// --- Classification ---------------------------------------------------------

const MAX_KEYWORD_MESSAGE_WORDS = 6;

/** Exact match, or a short message containing a keyword as whole words ("please STOP"). */
export function matchesStopKeyword(text: string): boolean {
  const norm = normalizeText(text);
  if (!norm) return false;
  const padded = ` ${norm} `;
  const short = norm.split(" ").length <= MAX_KEYWORD_MESSAGE_WORDS;
  return stopKeywords.some((k) => norm === k || (short && padded.includes(` ${k} `)));
}

export type InboundKind = "OPT_OUT_BUTTON" | "OPT_OUT_KEYWORD" | "SERVICE_DETAILS" | "HUMAN_REPLY" | "IGNORE";

export function classifyMessage(msg: WaMessage): InboundKind {
  const buttonPayload = msg.button?.payload ?? msg.interactive?.button_reply?.id;
  const buttonText = msg.button?.text ?? msg.interactive?.button_reply?.title;
  if (buttonPayload === BUTTON_PAYLOAD || (buttonText && matchesStopKeyword(buttonText))) {
    return "OPT_OUT_BUTTON";
  }
  const text = msg.text?.body ?? buttonText ?? msg.interactive?.list_reply?.title;
  if (text && matchesStopKeyword(text)) return "OPT_OUT_KEYWORD";
  // "Get Service Details" / "View Our Services" (button payload, button text, or typed): auto-reply, then flag a human.
  if ([buttonPayload, buttonText, text].some((v) => !!v && DETAILS_TRIGGERS.has(normalizeText(v)))) {
    return "SERVICE_DETAILS";
  }
  // Any other inbound content (text, media, other buttons) means a human should look.
  if (["text", "button", "interactive", "image", "audio", "video", "document", "voice", "sticker", "location", "contacts"].includes(msg.type)) {
    return "HUMAN_REPLY";
  }
  return "IGNORE";
}

// --- Processing -------------------------------------------------------------

const STATUS_RANK: Record<string, number> = { PENDING: 0, SENT: 1, DELIVERED: 2, READ: 3 };

async function claimEvent(eventKey: string, type: string, waId: string | undefined, payload: unknown): Promise<boolean> {
  try {
    await prisma.webhookEvent.create({
      data: { eventKey, type, waId: waId ?? null, payload: payload as Prisma.InputJsonValue },
    });
    return true;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return false; // Meta redelivery
    throw err;
  }
}

function inboundChatLine(msg: WaMessage): { messageType: ChatMessageType; body: string } {
  const buttonText = msg.button?.text ?? msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title;
  if (msg.type === "button" || msg.type === "interactive") {
    return { messageType: "BUTTON", body: buttonText ?? msg.button?.payload ?? msg.interactive?.button_reply?.id ?? "[button]" };
  }
  if (msg.type === "text") return { messageType: "TEXT", body: msg.text?.body ?? "" };
  return { messageType: "TEXT", body: `[${msg.type}]` }; // media etc.: we don't download it, just note it
}

/** Chat history is per lead; when several leads share a phone, the most recently contacted one owns the thread. */
async function primaryLeadId(phone: string): Promise<string | null> {
  const lead = await prisma.lead.findFirst({
    where: { phone },
    orderBy: [{ lastSentAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    select: { placeId: true },
  });
  return lead?.placeId ?? null;
}

async function handleMessage(msg: WaMessage): Promise<void> {
  if (!(await claimEvent(msg.id, "MESSAGE", msg.from, msg))) return;

  const phone = waIdToE164(msg.from);
  const kind = classifyMessage(msg);
  const now = new Date();
  const inboundLine = inboundChatLine(msg);

  const chatOwner = kind === "IGNORE" ? null : await primaryLeadId(phone);
  if (chatOwner) await recordChat({ placeId: chatOwner, direction: "INBOUND", wamid: msg.id, ...inboundLine });

  if (kind === "OPT_OUT_BUTTON" || kind === "OPT_OUT_KEYWORD") {
    await prisma.lead.updateMany({ where: { phone }, data: { lastInboundAt: now } });
    const changed = await optOutByPhone(phone, kind === "OPT_OUT_BUTTON" ? "USER_BUTTON" : "USER_KEYWORD");
    logger.info({ phone, kind, changed }, "Lead opted out");
  } else if (kind === "SERVICE_DETAILS") {
    await handleServiceDetails(phone, chatOwner, now);
  } else if (kind === "HUMAN_REPLY") {
    const leads = await prisma.lead.findMany({
      where: { phone },
      select: { placeId: true, aiPaused: true },
    });

    const primary = leads.find((l) => l.placeId === chatOwner);
    const aiWillHandle = Boolean(
      env.AI_AUTO_REPLY_ENABLED && chatOwner && primary && !primary.aiPaused
    );

    if (aiWillHandle) {
      await prisma.lead.updateMany({ where: { phone }, data: { lastInboundAt: now } });
      scheduleAiReply(chatOwner!);
      logger.info({ phone, chatOwner }, "Inbound reply queued for AI responder");
    } else {
      // Flag only; the drip keeps running by design.
      await prisma.lead.updateMany({
        where: { phone },
        data: { lastInboundAt: now, awaitingHumanReply: true },
      });
      for (const { placeId } of leads) {
        const lead = await prisma.lead.findUnique({ where: { placeId } });
        if (lead) notifyLeadGenerator("REPLIED", lead);
      }
      if (chatOwner) {
        void notifyTeamOnWhatsApp(
          chatOwner,
          `New client message (AI paused): ${inboundLine.body || "[media]"}`
        );
      }
      logger.info({ phone, leads: leads.length }, "Inbound reply flagged for human follow-up");
    }
  }

  await prisma.webhookEvent.update({ where: { eventKey: msg.id }, data: { processedAt: now } });
}

/**
 * The lead tapped "Get Service Details" / "View Our Services". That opens the 24h window, so reply immediately
 * with the overview + purchase link, flag the lead for a human, notify the CRM (HUMAN_REPLY_NEEDED), and alert
 * the sales team on WhatsApp. Leads that opted out are never auto-replied to.
 */
async function handleServiceDetails(phone: string, chatOwner: string | null, now: Date): Promise<void> {
  const leads = await prisma.lead.findMany({ where: { phone } });
  const active = leads.filter((l) => l.isInterested && !l.archivedAt);

  if (active.length === 0) {
    await prisma.lead.updateMany({ where: { phone }, data: { lastInboundAt: now } });
    logger.info({ phone }, "Service-details request from an opted-out number; no auto-reply sent");
    return;
  }

  const replyOwner = chatOwner && active.some((l) => l.placeId === chatOwner) ? chatOwner : active[0]!.placeId;
  const primary = active.find((l) => l.placeId === replyOwner);
  const aiEnabledForLead = Boolean(env.AI_AUTO_REPLY_ENABLED && primary && !primary.aiPaused);

  // Only flag for human follow-up if AI is disabled or paused for this lead.
  await prisma.lead.updateMany({
    where: { phone, isInterested: true, archivedAt: null },
    data: aiEnabledForLead
      ? { lastInboundAt: now }
      : { lastInboundAt: now, awaitingHumanReply: true },
  });

  const text = serviceDetailsText();
  try {
    const wamid = await sendWhatsAppText({ toE164: phone, text, previewUrl: true });
    await recordChat({ placeId: replyOwner, direction: "OUTBOUND", messageType: "TEXT", body: text, wamid });
  } catch (err) {
    logger.error({ phone, err: (err as Error).message }, "Service-details auto-reply failed");
  }

  if (!aiEnabledForLead) {
    for (const { placeId } of active) {
      const fresh = await prisma.lead.findUnique({ where: { placeId } });
      if (fresh) notifyLeadGenerator("REPLIED", fresh, { detail: "GET_SERVICE_DETAILS" });
    }
    void notifyTeamOnWhatsApp(
      replyOwner,
      "Client tapped Get Service Details (AI paused) and received the service overview."
    );
  }

  logger.info(
    { phone, leads: active.length, aiEnabledForLead },
    aiEnabledForLead
      ? "Service details sent; AI remains active for follow-ups"
      : "Service details sent; lead flagged for human follow-up"
  );
}

async function handleStatus(st: WaStatus): Promise<void> {
  const eventKey = `${st.id}:${st.status}`;
  if (!(await claimEvent(eventKey, "STATUS", st.recipient_id, st))) return;

  const log = await prisma.sendLog.findUnique({ where: { waMessageId: st.id } });
  if (log) {
    const now = new Date();
    if (st.status === "delivered" || st.status === "read") {
      const next = st.status === "read" ? "READ" : "DELIVERED";
      // Statuses can arrive out of order; never move backwards.
      if ((STATUS_RANK[next] ?? 0) > (STATUS_RANK[log.status] ?? 0)) {
        await prisma.sendLog.update({
          where: { id: log.id },
          data: {
            status: next,
            ...(next === "DELIVERED" ? { deliveredAt: now } : { readAt: now, deliveredAt: log.deliveredAt ?? now }),
          },
        });
        const lead = await prisma.lead.findUnique({ where: { placeId: log.placeId } });
        if (lead) {
          notifyLeadGenerator(next === "READ" ? "MESSAGE_READ" : "MESSAGE_DELIVERED", lead, {
            messageNumber: log.messageNumber,
            waMessageId: st.id,
          });
        }
      }
    } else if (st.status === "failed") {
      const err = st.errors?.[0];
      const code = err?.code;
      const detail = err?.error_data?.details ?? err?.message ?? err?.title ?? "delivery failed";
      await prisma.sendLog.update({
        where: { id: log.id },
        data: { status: "FAILED", errorCode: code ?? null, error: detail.slice(0, 500) },
      });
      // 131026 = not a WhatsApp user / undeliverable: stop wasting sends on this number.
      const unreachable = code === 131026;
      const lead = await prisma.lead.update({
        where: { placeId: log.placeId },
        data: { lastError: `${code ?? "ERR"}: ${detail}`.slice(0, 500), ...(unreachable ? { isUnreachable: true } : {}) },
      });
      notifyLeadGenerator("FAILED", lead, { messageNumber: log.messageNumber, waMessageId: st.id, detail: detail.slice(0, 200) });
    }
  }
  await prisma.webhookEvent.update({ where: { eventKey }, data: { processedAt: new Date() } });
}

export async function processWebhook(payload: WebhookPayload): Promise<void> {
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value) continue;
      for (const msg of value.messages ?? []) {
        try { await handleMessage(msg); } catch (err) { logger.error({ err, id: msg.id }, "Failed to process inbound message"); }
      }
      for (const st of value.statuses ?? []) {
        try { await handleStatus(st); } catch (err) { logger.error({ err, id: st.id }, "Failed to process status update"); }
      }
    }
  }
}