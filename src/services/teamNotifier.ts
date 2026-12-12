import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { prisma } from "../lib/prisma.js";
import { sendTemplate } from "./whatsapp.js";

const COOLDOWN_MS = Number(env.TEAM_ALERT_COOLDOWN_MS || 30 * 60 * 1000);
const lastAlertedAt = new Map<string, number>();

/** Meta rejects \n, \t, and 4+ consecutive spaces inside template parameters. */
function sanitizeParam(text: string, maxLen: number): string {
    const cleaned = text
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\s{2,}/g, " ")
        .trim();
    if (!cleaned) return "-";
    return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen - 3).trimEnd() + "...";
}

export async function notifyTeamOnWhatsApp(
    placeId: string,
    summary: string,
    force = false
): Promise<void> {
    const rawPhones = (env.TEAM_ALERT_PHONES || "").trim();
    const templateName = (env.TEAM_ALERT_TEMPLATE || "").trim();
    if (!rawPhones || !templateName) {
        logger.warn({ placeId }, "Skipping team alert: TEAM_ALERT_PHONES or TEAM_ALERT_TEMPLATE not set");
        return;
    }

    const now = Date.now();
    const prev = lastAlertedAt.get(placeId) || 0;
    if (!force && now - prev < COOLDOWN_MS) {
        logger.info({ placeId, remainingMs: COOLDOWN_MS - (now - prev) }, "Skipping team alert: cooldown active");
        return;
    }

    const lead = await prisma.lead.findUnique({ where: { placeId } });
    if (!lead || !lead.phone) return;

    const crmUrl = (env.CRM_DASHBOARD_URL || "https://leadpro.200.97.166.229.sslip.io").trim();

    const params = [
        sanitizeParam(lead.name || "Unknown Lead", 60),
        lead.phone,
        sanitizeParam(summary, 300),
        crmUrl,
    ];

    const teamNumbers = rawPhones
        .split(",")
        .map((p) => p.replace(/\D/g, ""))
        .filter(Boolean);

    lastAlertedAt.set(placeId, now);

    let sentCount = 0;

    for (const teamPhone of teamNumbers) {
        try {
            const wamid = await sendTemplate({
                to: teamPhone,
                templateName,
                params,
            });
            sentCount++;
            logger.info({ placeId, teamPhone, wamid }, "Team WhatsApp handoff alert sent");
        } catch (err) {
            logger.error(
                { placeId, teamPhone, err: (err as Error).message },
                "Failed to send team WhatsApp alert"
            );
        }
    }

    if (sentCount > 0) {
        await prisma.lead.updateMany({
            where: { phone: lead.phone, archivedAt: null },
            data: { aiPaused: true, awaitingHumanReply: true },
        });
        logger.info({ placeId, phone: lead.phone }, "Drip and AI paused after team handoff alert");
    }
}