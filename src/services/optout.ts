import { prisma, Prisma } from "../lib/prisma.js";
import { notifyLeadGenerator } from "./notifier.js";

export type OptOutReason = "USER_BUTTON" | "USER_KEYWORD" | "ADMIN";

/**
 * Opts a lead out: isInterested=false, archivedAt set, a do-not-contact snapshot
 * stored (phone is also used as a suppression key on future imports).
 * The Lead row is kept so status lookups keep working. Idempotent.
 * Returns true if the lead changed state.
 */
export async function optOutLead(placeId: string, reason: OptOutReason): Promise<boolean> {
  const result = await prisma.$transaction(async (tx) => {
    const lead = await tx.lead.findUnique({ where: { placeId } });
    if (!lead || !lead.isInterested) return null;

    const updated = await tx.lead.update({
      where: { placeId },
      data: { isInterested: false, archivedAt: new Date(), awaitingHumanReply: false },
    });
    await tx.archivedLead.upsert({
      where: { placeId },
      create: {
        placeId,
        phone: lead.phone,
        reason,
        snapshot: JSON.parse(JSON.stringify(lead)) as Prisma.InputJsonValue,
      },
      update: { reason, phone: lead.phone },
    });
    return updated;
  });

  if (!result) return false;
  notifyLeadGenerator("OPTED_OUT", result);
  return true;
}

/** Opts out every lead sharing this phone; records a phone-only suppression if none match. */
export async function optOutByPhone(phone: string, reason: OptOutReason): Promise<number> {
  const leads = await prisma.lead.findMany({ where: { phone }, select: { placeId: true } });
  let changed = 0;
  for (const { placeId } of leads) {
    if (await optOutLead(placeId, reason)) changed++;
  }
  const alreadySuppressed = await prisma.archivedLead.findFirst({ where: { phone } });
  if (!alreadySuppressed) {
    await prisma.archivedLead.create({ data: { phone, reason } });
  }
  return changed;
}
