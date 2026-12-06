import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { e164ToWaId } from "../utils/phone.js";
import { getConfig } from "./runtimeConfig.js";

/**
 * - LEAD:      this recipient can't be messaged; stop trying for this lead.
 * - RETRY:     this send failed definitively; safe to retry on a later run.
 * - TEMPLATE:  this template is missing / pending approval / paused. Other templates still work,
 *              so only leads needing THIS template wait; the run continues.
 * - GLOBAL:    account/token/rate problem; abort the whole run.
 * - NETWORK:   could not even connect (refused / DNS / unreachable). The message was certainly NOT
 *              sent, so the slot is released and the run stops until connectivity is back.
 * - AMBIGUOUS: no HTTP response (timeout/network); the message may or may not
 *              have been accepted, so it must NOT be retried automatically.
 */
export type ErrorScope = "LEAD" | "RETRY" | "TEMPLATE" | "GLOBAL" | "NETWORK" | "AMBIGUOUS";

// Errors raised before any bytes reach the server: safe to retry without risking a duplicate.
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ERR_INVALID_URL"]);

export class WhatsAppError extends Error {
  constructor(
    message: string,
    readonly scope: ErrorScope,
    readonly code?: number,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "WhatsAppError";
  }
}

// Not exhaustive; unknown codes default to RETRY (bounded by MAX_FAILED_ATTEMPTS).
// Template problems: 132000 param count, 132001 not found/not approved, 132005 text too long, 132007 policy, 132012 param format, 132015 paused, 132016 disabled
const TEMPLATE_CODES = new Set([132000, 132001, 132005, 132007, 132012, 132015, 132016]);
const LEAD_CODES = new Set([131026, 131021]); // undeliverable / not on WhatsApp / recipient is sender
const GLOBAL_CODES = new Set([
  0, 3, 10, 190, 368, // auth, permission, token, blocked
  80007, 130429, 131048, // rate limits / spam-rate limit
  131030, 131031, 131042, 131045, // recipient list, account locked, payment issue, unregistered
  133010, 133016,
]);

function classify(code: number | undefined, status: number): ErrorScope {
  if (code !== undefined && TEMPLATE_CODES.has(code)) return "TEMPLATE";
  if (code !== undefined && LEAD_CODES.has(code)) return "LEAD";
  if (code !== undefined && GLOBAL_CODES.has(code)) return "GLOBAL";
  if (status === 401 || status === 403) return "GLOBAL";
  return "RETRY";
}


/** POSTs one message to the Cloud API and returns its wamid. Shared by template and text sends. */
async function postMessage(message: Record<string, unknown>): Promise<string> {
  const cfg = await getConfig();
  let res: Response;
  try {
    res = await fetch(`${env.GRAPH_API_BASE_URL}/${cfg.graphVersion}/${cfg.phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", ...message }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    const code: string | undefined = (err as { cause?: { code?: string } })?.cause?.code;
    if (code && NOT_CONNECTED.has(code)) {
      throw new WhatsAppError(
        `Cannot connect to WhatsApp API at ${env.GRAPH_API_BASE_URL} (${code}). Check internet/firewall/VPN and that GRAPH_API_BASE_URL is not a leftover test setting.`,
        "NETWORK",
      );
    }
    throw new WhatsAppError(`No response from WhatsApp API: ${(err as Error).message}`, "AMBIGUOUS");
  }

  const body = (await res.json().catch(() => ({}))) as {
    messages?: { id: string }[];
    error?: { message?: string; code?: number; error_data?: { details?: string } };
  };

  if (!res.ok || !body.messages?.[0]?.id) {
    const code = body.error?.code;
    const detail = body.error?.error_data?.details ?? body.error?.message ?? res.statusText;
    logger.warn({ code, status: res.status, detail }, "WhatsApp send rejected");
    throw new WhatsAppError(detail, classify(code, res.status), code, res.status);
  }
  return body.messages[0].id;
}

export interface SendTemplateInput {
  /** Digits-only wa_id, e.g. 918527811336 */
  to: string;
  templateName: string;
  params: string[];
  /** Payloads for quick-reply buttons, by button position (0-based). Static URL buttons need nothing. */
  quickReplyPayloads?: { index: number; payload: string }[];
}

export async function sendTemplate(input: SendTemplateInput): Promise<string> {
  const cfg = await getConfig();
  const components: unknown[] = [];
  if (input.params.length > 0) {
    components.push({ type: "body", parameters: input.params.map((text) => ({ type: "text", text })) });
  }
  for (const { index, payload } of input.quickReplyPayloads ?? []) {
    components.push({
      type: "button",
      sub_type: "quick_reply",
      index: String(index),
      parameters: [{ type: "payload", payload }],
    });
  }
  return postMessage({
    to: input.to,
    type: "template",
    template: {
      name: input.templateName,
      language: { code: cfg.templateLanguage },
      ...(components.length ? { components } : {}),
    },
  });
}

export interface SendTextInput {
  toE164: string;
  text: string;
  /** Render a link preview for the first URL in the text. */
  previewUrl?: boolean;
}

/**
 * Free-form text. Only deliverable inside the 24h customer-service window, i.e. after the lead
 * messaged us (a quick-reply tap counts). Outside it Meta rejects with 131047.
 */
export async function sendWhatsAppText(input: SendTextInput): Promise<string> {
  return postMessage({
    to: e164ToWaId(input.toE164),
    type: "text",
    text: { body: input.text, preview_url: input.previewUrl ?? false },
  });
}
