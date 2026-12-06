import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";

/**
 * Settings that the CRM can push at runtime (stored in ServiceConfig, falling back
 * to env). Cached briefly so multiple replicas pick changes up within TTL.
 */
export interface RuntimeConfig {
  accessToken: string;
  phoneNumberId: string;
  wabaId: string;
  graphVersion: string;
  templateLanguage: string;
  sendingEnabled: boolean;
  webhookUrl: string | undefined;
  webhookSecret: string | undefined;
}

export const CONFIG_KEYS = [
  "accessToken", "phoneNumberId", "wabaId", "graphVersion", "templateLanguage",
  "sendingEnabled", "webhookUrl", "webhookSecret",
] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

const TTL_MS = 10_000;
let cache: { at: number; rows: Map<string, string> } | null = null;

async function rows(): Promise<Map<string, string>> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.rows;
  const all = await prisma.serviceConfig.findMany();
  cache = { at: Date.now(), rows: new Map(all.map((r) => [r.key, r.value])) };
  return cache.rows;
}

export async function getConfig(): Promise<RuntimeConfig> {
  const o = await rows();
  return {
    accessToken: o.get("accessToken") ?? env.WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: o.get("phoneNumberId") ?? env.WHATSAPP_PHONE_NUMBER_ID,
    wabaId: o.get("wabaId") ?? env.WHATSAPP_WABA_ID,
    graphVersion: o.get("graphVersion") ?? env.GRAPH_API_VERSION,
    templateLanguage: o.get("templateLanguage") ?? env.TEMPLATE_LANGUAGE,
    sendingEnabled: (o.get("sendingEnabled") ?? "true") === "true",
    webhookUrl: o.get("webhookUrl") ?? env.LEAD_GENERATOR_WEBHOOK_URL,
    webhookSecret: o.get("webhookSecret") ?? env.LEAD_GENERATOR_WEBHOOK_SECRET,
  };
}

/** Upserts the provided keys (undefined = untouched, "" = remove override). */
export async function updateConfig(patch: Partial<Record<ConfigKey, string | boolean>>): Promise<void> {
  for (const key of CONFIG_KEYS) {
    const v = patch[key];
    if (v === undefined) continue;
    if (v === "") {
      await prisma.serviceConfig.deleteMany({ where: { key } });
    } else {
      const value = String(v);
      await prisma.serviceConfig.upsert({ where: { key }, create: { key, value }, update: { value } });
    }
  }
  cache = null;
}

const mask = (v: string | undefined) => (v ? `••••${v.slice(-4)}` : "");

export async function getMaskedConfig() {
  const c = await getConfig();
  const o = await rows();
  return {
    accessToken: mask(c.accessToken),
    phoneNumberId: c.phoneNumberId,
    wabaId: c.wabaId,
    graphVersion: c.graphVersion,
    templateLanguage: c.templateLanguage,
    sendingEnabled: c.sendingEnabled,
    webhookUrl: c.webhookUrl ?? "",
    webhookSecret: mask(c.webhookSecret),
    overridden: CONFIG_KEYS.filter((k) => o.has(k)),
  };
}
