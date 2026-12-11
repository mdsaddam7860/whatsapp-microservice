import "dotenv/config";
import { z } from "zod";
import { SERVICES, isServiceType, type ServiceType } from "../templates/definitions.js";

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== "" ? v.trim() : undefined));

const DEFAULT_SERVICE_DETAILS_MESSAGE =
  "Thanks for your interest! Here's an overview of what we offer:\n\n" +
  "• Web Development: fast, mobile-friendly websites\n" +
  "• AI Automation: automate enquiries, follow-ups and bookings\n" +
  "• API Integration: connect the tools you already use\n\n" +
  "Every project starts with a free scoping call. Pricing and timeline depend on scope, " +
  "and our team will send you a clear quote.\n\n" +
  "You can view packages and purchase online at the link below, or just reply here and a team member will help you.";

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  LOG_LEVEL: z.string().default("info"),
  DATABASE_URL: z.string().min(1),

  WHATSAPP_ACCESS_TOKEN: z.string().min(1),
  WHATSAPP_PHONE_NUMBER_ID: z.string().min(1),
  WHATSAPP_WABA_ID: z.string().min(1),
  WHATSAPP_APP_SECRET: z.string().min(1),
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().min(1),
  GRAPH_API_VERSION: z.string().default("v25.0"),
  GRAPH_API_BASE_URL: z.string().default("https://graph.facebook.com"),

  GOOGLE_PLACES_API_KEY: optionalString,
  DEFAULT_COUNTRY_CODE: z.string().length(2).default("IN"),

  ADMIN_API_KEY: z.string().min(16, "ADMIN_API_KEY must be at least 16 chars"),
  LEAD_GENERATOR_API_KEY: z.string().min(16, "LEAD_GENERATOR_API_KEY must be at least 16 chars"),

  CRON_ENABLED: bool.default(true),
  CRON_SCHEDULE: z.string().default("0 9 * * *"),
  CRON_TIMEZONE: z.string().default("Asia/Kolkata"),
  MIN_HOURS_BETWEEN_SENDS: z.coerce.number().nonnegative().default(24),
  MAX_SENDS_PER_RUN: z.coerce.number().int().positive().default(250),
  SEND_DELAY_MS: z.coerce.number().int().nonnegative().default(300),
  MAX_FAILED_ATTEMPTS: z.coerce.number().int().positive().default(5),
  // Safety cap on messages sent per POST /api/integration/send-batch run (Meta's starter tier is 250/day per portfolio).
  DAILY_SEND_LIMIT: z.coerce.number().int().positive().default(200),

  // Where leads can view and buy services. Used by the "View & Buy Online" template button and the auto-reply.
  SERVICE_PURCHASE_URL: z.url(),
  // Sent when a lead taps "Get Service Details". The purchase URL is appended if the text doesn't already contain it.
  // A literal "\n" in the .env value becomes a newline.
  SERVICE_DETAILS_MESSAGE: optionalString.transform((v) => (v ?? DEFAULT_SERVICE_DETAILS_MESSAGE).replace(/\\n/g, "\n")),

  STOP_KEYWORDS: z
    .string()
    .default("STOP,UNSUBSCRIBE,NOT INTERESTED,OPT OUT,DON'T MESSAGE,DO NOT MESSAGE"),

  SENDER_BUSINESS_NAME: z.string().default("Your Company"),
  TEMPLATE_PREFIX: z
    .string()
    .regex(/^[a-z0-9_]+$/, "TEMPLATE_PREFIX must be lowercase letters, digits or underscores")
    .default("biz"),
  TEMPLATE_LANGUAGE: z.string().default("en"),
  // Which pitch types may be enrolled. Add ai_automation / api_integration once their templates are APPROVED.
  ENABLED_SERVICE_TYPES: z.string().default("web_development"),

  LEAD_GENERATOR_WEBHOOK_URL: optionalString.pipe(z.url().optional()),
  LEAD_GENERATOR_WEBHOOK_SECRET: optionalString, // if set, callbacks carry X-Webhook-Signature (HMAC-SHA256)

  // Dev only: send this already-approved, parameterless template (e.g. Meta's `hello_world`)
  // instead of biz_seq_NN. Refused when NODE_ENV=production.
  TEST_TEMPLATE_OVERRIDE: optionalString,

  GEMINI_API_KEY: optionalString,
  GEMINI_MODEL: optionalString,
  AI_AUTO_REPLY_ENABLED: bool,
  AI_TEST_PHONES: optionalString,
  AI_DEBOUNCE_MS: optionalString,

  TEAM_ALERT_PHONES: optionalString,
  TEAM_ALERT_TEMPLATE: optionalString,
  TEAM_ALERT_LANG: optionalString,
  TEAM_ALERT_COOLDOWN_MS: optionalString,
  CRM_DASHBOARD_URL: optionalString,
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Fail fast with a readable message; the logger isn't available yet.
  console.error("Invalid environment configuration:");
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = parsed.data;

if (env.TEST_TEMPLATE_OVERRIDE && env.NODE_ENV === "production") {
  console.error("TEST_TEMPLATE_OVERRIDE must not be set when NODE_ENV=production");
  process.exit(1);
}

export const TOTAL_MESSAGES = 15;

export function normalizeText(input: string): string {
  return input
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .toUpperCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalised STOP keywords: uppercase, curly apostrophes folded to straight. */
export const stopKeywords: string[] = env.STOP_KEYWORDS.split(",")
  .map((k) => normalizeText(k))
  .filter(Boolean);

export const enabledServiceTypes: Set<ServiceType> = new Set(
  env.ENABLED_SERVICE_TYPES.split(",").map((x) => x.trim()).filter(isServiceType),
);
export const isServiceEnabled = (v: unknown): v is ServiceType => isServiceType(v) && enabledServiceTypes.has(v);

/**
 * Generic set `<prefix>_seq_NN` is the Web Development pitch (website-audit copy), so web_development
 * and "no service type" share it. Other services use `<prefix>_<slug>_seq_NN`.
 */
export function templateName(messageNumber: number, serviceType?: string | null): string {
  const nn = String(messageNumber).padStart(2, "0");
  if (isServiceType(serviceType) && serviceType !== "web_development") {
    return `${env.TEMPLATE_PREFIX}_${SERVICES[serviceType].slug}_seq_${nn}`;
  }
  return `${env.TEMPLATE_PREFIX}_seq_${nn}`;
}
