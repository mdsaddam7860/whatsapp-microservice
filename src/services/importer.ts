import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { isBlank, normalizePhone } from "../utils/phone.js";
import { fetchPlacePhone } from "./places.js";
import { isServiceEnabled } from "../config/env.js";
import { normalizeServiceType, type ServiceType } from "../templates/definitions.js";

const maybeString = z.preprocess(
  (v) => (typeof v === "number" ? String(v) : v),
  z.string().nullish(),
);
const maybeNumber = z.preprocess(
  (v) => (v === "" || v === null || v === undefined ? undefined : Number(v)),
  z.number().finite().optional(),
);

/**
 * Lenient on purpose: accepts the LeadAdmin PRO export shape (audit.* nested) and
 * flat equivalents. Unknown fields are ignored. Adjust here if the export changes.
 */
const leadSchema = z.object({
  placeId: z.string().min(1),
  name: z.string().min(1),
  category: maybeString,
  niche: maybeString,
  phone: maybeString,
  address: maybeString,
  subArea: maybeString,
  city: maybeString,
  websiteUrl: maybeString,
  website: maybeString,
  rating: maybeNumber,
  audit: z
    .object({
      leadType: maybeString,
      score: maybeNumber,
      issues: z.array(z.string()).nullish(),
      hasSsl: z.boolean().nullish(),
    })
    .nullish(),
  leadType: maybeString,
  auditScore: maybeNumber,
  auditIssues: z.array(z.string()).nullish(),
  hasSsl: z.boolean().nullish(),
  serviceType: z.string().nullish(),
  /** Begin the drip at this message (1-15). Messages before it are never sent. */
  startMessage: maybeNumber,
});

export const importBodySchema = z.union([
  z.array(z.unknown()),
  z.object({ leads: z.array(z.unknown()) }).transform((b) => b.leads),
]);

const LEAD_TYPE_MAP: Record<string, string> = {
  NO_WEBSITE: "NO_WEBSITE",
  BROKEN_SITE: "BROKEN_SITE",
  BROKEN_WEBSITE: "BROKEN_SITE",
  EXPIRED_DOMAIN: "BROKEN_SITE",
  PARKED_DOMAIN: "BROKEN_SITE",
  POOR_SEO: "POOR_SEO",
  HEALTHY: "HEALTHY",
};

export function normalizeLeadType(raw: string | null | undefined): string {
  const key = (raw ?? "").trim().toUpperCase().replace(/[\s/-]+/g, "_");
  return LEAD_TYPE_MAP[key] ?? "POOR_SEO";
}

const urlOrNull = (v: string | null | undefined) => (isBlank(v) ? null : v!.trim());

export interface ImportResult {
  success: true;
  /** Leads processed (created + already existing). */
  count: number;
  created: number;
  skippedExisting: number;
  withoutWhatsAppPhone: number;
  suppressed: number;
  enriched: number;
  invalid: { index: number; placeId?: string; error: string }[];
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

export async function importLeads(rawLeads: unknown[]): Promise<ImportResult> {
  const invalid: ImportResult["invalid"] = [];
  const parsed = new Map<string, z.infer<typeof leadSchema>>();

  rawLeads.forEach((raw, index) => {
    const r = leadSchema.safeParse(raw);
    if (!r.success) {
      const placeId = (raw as { placeId?: string } | null)?.placeId;
      invalid.push({
        index,
        ...(placeId ? { placeId } : {}),
        error: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
      return;
    }
    const { serviceType: rawService, startMessage } = r.data;
    // Accepts the CRM's WEB_DEV / AI_AUTOMATION / INTEGRATION as well as the stored keys; stored canonical.
    let serviceType: ServiceType | null = null;
    if (rawService != null && rawService.trim() !== "") {
      serviceType = normalizeServiceType(rawService);
      if (!serviceType || !isServiceEnabled(serviceType)) {
        invalid.push({ index, placeId: r.data.placeId, error: `serviceType: "${rawService}" is unknown or not enabled (ENABLED_SERVICE_TYPES)` });
        return;
      }
    }
    if (startMessage != null && (!Number.isInteger(startMessage) || startMessage < 1 || startMessage > 15)) {
      invalid.push({ index, placeId: r.data.placeId, error: "startMessage: must be an integer 1-15" });
      return;
    }
    if (!parsed.has(r.data.placeId)) parsed.set(r.data.placeId, { ...r.data, serviceType });
  });

  const ids = [...parsed.keys()];
  const existing = new Set(
    (await prisma.lead.findMany({ where: { placeId: { in: ids } }, select: { placeId: true } })).map(
      (l) => l.placeId,
    ),
  );
  const fresh = ids.filter((id) => !existing.has(id)).map((id) => parsed.get(id)!);

  // Normalise phones; only call Places for new leads lacking a usable mobile number.
  let enriched = 0;
  const prepared = await pool(fresh, 5, async (l) => {
    let phone = normalizePhone(l.phone);
    if (!phone?.isMobile) {
      const found = await fetchPlacePhone(l.placeId);
      const candidate = normalizePhone(found);
      if (candidate?.isMobile) {
        phone = candidate;
        enriched++;
      }
    }
    return { l, phone: phone?.isMobile ? phone : null };
  });

  // Previously opted-out numbers are never re-activated by an import.
  const phones = prepared.map((p) => p.phone?.e164).filter((p): p is string => !!p);
  const suppressedPhones = new Set(
    (
      await prisma.archivedLead.findMany({
        where: { phone: { in: phones } },
        select: { phone: true },
      })
    ).map((a) => a.phone),
  );

  let withoutPhone = 0;
  let suppressed = 0;
  const now = new Date();
  const rows = prepared.map(({ l, phone }) => {
    const isSuppressed = !!phone && suppressedPhones.has(phone.e164);
    if (!phone) withoutPhone++;
    if (isSuppressed) suppressed++;
    return {
      placeId: l.placeId,
      name: l.name,
      category: l.category ?? null,
      niche: l.niche ?? null,
      phone: phone?.e164 ?? null,
      rawPhone: l.phone ?? null,
      address: l.address ?? null,
      subArea: l.subArea ?? null,
      city: l.city ?? null,
      websiteUrl: urlOrNull(l.websiteUrl ?? l.website),
      rating: l.rating ?? null,
      auditIssues: l.audit?.issues ?? l.auditIssues ?? [],
      leadType: normalizeLeadType(l.audit?.leadType ?? l.leadType),
      auditScore: l.audit?.score != null ? Math.round(l.audit.score) : l.auditScore != null ? Math.round(l.auditScore) : null,
      hasSsl: l.audit?.hasSsl ?? l.hasSsl ?? null,
      serviceType: l.serviceType ? l.serviceType : null,
      sentMessageNumber: (l.startMessage ?? 1) - 1,
      isInterested: !isSuppressed,
      archivedAt: isSuppressed ? now : null,
      lastError: isSuppressed
        ? "PHONE_PREVIOUSLY_OPTED_OUT"
        : phone
          ? null
          : "NO_WHATSAPP_CAPABLE_PHONE",
    };
  });

  // skipDuplicates makes concurrent imports of the same placeId safe.
  const { count: created } = await prisma.lead.createMany({ data: rows, skipDuplicates: true });

  logger.info(
    { received: rawLeads.length, created, existing: existing.size, enriched, withoutPhone, suppressed, invalid: invalid.length },
    "Lead import finished",
  );

  return {
    success: true,
    count: ids.length,
    created,
    skippedExisting: ids.length - created,
    withoutWhatsAppPhone: withoutPhone,
    suppressed,
    enriched,
    invalid,
  };
}
