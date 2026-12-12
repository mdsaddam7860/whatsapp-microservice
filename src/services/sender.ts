import { env, TOTAL_MESSAGES, templateName } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { prisma, Prisma } from "../lib/prisma.js";
import { e164ToWaId } from "../utils/phone.js";
import {
  BUTTON_PAYLOAD, bodyForMessage, DETAILS_BUTTON_INDEX, DETAILS_BUTTON_PAYLOAD, NOT_INTERESTED_BUTTON_INDEX, renderTemplateBody,
} from "../templates/definitions.js";
import { recordChat } from "./chat.js";
import { buildTemplateParams } from "./finding.js";
import { notifyLeadGenerator } from "./notifier.js";
import { getConfig } from "./runtimeConfig.js";
import { sendTemplate, WhatsAppError, type ErrorScope } from "./whatsapp.js";

/**
 * A daily cron fires at the same wall-clock time, but yesterday's sends finished
 * a few minutes after the cron started. Without a grace period those leads would
 * miss today's run by seconds and slip a whole day. 1h keeps "~24h" honest.
 */
const GAP_GRACE_MS = 60 * 60 * 1000;

function gapCutoff(now = Date.now()): Date {
  return new Date(now - env.MIN_HOURS_BETWEEN_SENDS * 3_600_000 + GAP_GRACE_MS);
}

export type SendOutcome =
  | { status: "SENT"; messageNumber: number; waMessageId: string; sequenceComplete: boolean }
  | { status: "SKIPPED"; reason: string; template?: string }
  | { status: "FAILED"; reason: string; scope: ErrorScope; messageNumber: number };

export interface SendOptions {
  /** Manual override: ignore the minimum gap and the failure cap. Opt-outs are always honoured. */
  force?: boolean;
  /** Ignore only the minimum gap between sends (failure cap, opt-outs etc. still apply). */
  bypassCooldown?: boolean;
  /** Re-claim a slot left PENDING by a timeout, after you've confirmed it was NOT delivered. */
  releaseAmbiguous?: boolean;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/**
 * Claims (placeId, messageNumber) via the UNIQUE constraint. Returns true only for
 * the single caller allowed to send this message.
 */
async function claimSlot(
  placeId: string,
  messageNumber: number,
  template: string,
  releaseAmbiguous: boolean,
): Promise<{ claimed: true } | { claimed: false; reason: string }> {
  try {
    await prisma.sendLog.create({
      data: { placeId, messageNumber, templateName: template, status: "PENDING" },
    });
    return { claimed: true };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }

  const existing = await prisma.sendLog.findUnique({
    where: { placeId_messageNumber: { placeId, messageNumber } },
  });
  if (!existing) return { claimed: false, reason: "CLAIM_RACE" };

  if (existing.status === "FAILED" || (existing.status === "PENDING" && releaseAmbiguous)) {
    const { count } = await prisma.sendLog.updateMany({
      where: { id: existing.id, status: existing.status },
      data: { status: "PENDING", attempts: { increment: 1 }, error: null, errorCode: null },
    });
    return count === 1 ? { claimed: true } : { claimed: false, reason: "CLAIM_RACE" };
  }
  if (existing.status === "PENDING") return { claimed: false, reason: "SEND_IN_FLIGHT_OR_AMBIGUOUS" };

  // Already sent according to the log but the lead counter didn't advance: reconcile.
  await prisma.lead.updateMany({
    where: { placeId, sentMessageNumber: messageNumber - 1 },
    data: { sentMessageNumber: messageNumber, isSent: true, lastSentAt: existing.sentAt ?? new Date() },
  });
  return { claimed: false, reason: "ALREADY_SENT_RECONCILED" };
}

export async function sendNextMessage(
  placeId: string,
  opts: SendOptions = {},
): Promise<SendOutcome> {
  if (!(await getConfig()).sendingEnabled) return { status: "SKIPPED", reason: "SENDING_DISABLED" };
  const lead = await prisma.lead.findUnique({ where: { placeId } });
  if (!lead) return { status: "SKIPPED", reason: "NOT_FOUND" };
  if (!lead.isInterested || lead.archivedAt) return { status: "SKIPPED", reason: "OPTED_OUT" };
  if (lead.isUnreachable) return { status: "SKIPPED", reason: "UNREACHABLE" };
  if (!lead.phone) return { status: "SKIPPED", reason: "NO_WHATSAPP_PHONE" };
  if (lead.sentMessageNumber >= TOTAL_MESSAGES) return { status: "SKIPPED", reason: "SEQUENCE_COMPLETE" };
  if (!opts.force) {
    if (lead.failedAttempts >= env.MAX_FAILED_ATTEMPTS) return { status: "SKIPPED", reason: "TOO_MANY_FAILURES" };
    if (!opts.bypassCooldown && lead.lastSentAt && lead.lastSentAt > gapCutoff()) return { status: "SKIPPED", reason: "TOO_SOON" };
  }

  const messageNumber = lead.sentMessageNumber + 1;
  const template = env.TEST_TEMPLATE_OVERRIDE ?? templateName(messageNumber, lead.serviceType);

  const claim = await claimSlot(placeId, messageNumber, template, opts.releaseAmbiguous ?? false);
  if (!claim.claimed) return { status: "SKIPPED", reason: claim.reason };

  let waMessageId: string;
  const params = env.TEST_TEMPLATE_OVERRIDE ? [] : buildTemplateParams(lead, lead.serviceType);
  try {
    waMessageId = await sendTemplate({
      to: e164ToWaId(lead.phone),
      templateName: template,
      params,
      ...(env.TEST_TEMPLATE_OVERRIDE
        ? {}
        : {
          quickReplyPayloads: [
            { index: DETAILS_BUTTON_INDEX, payload: DETAILS_BUTTON_PAYLOAD },
            { index: NOT_INTERESTED_BUTTON_INDEX, payload: BUTTON_PAYLOAD },
          ],
        }),
    });
  } catch (err) {
    const e =
      err instanceof WhatsAppError ? err : new WhatsAppError((err as Error).message, "RETRY");

    if (e.scope === "AMBIGUOUS") {
      // Leave the slot PENDING: the message may have gone out. Never auto-retry.
      await prisma.sendLog.update({
        where: { placeId_messageNumber: { placeId, messageNumber } },
        data: { error: e.message.slice(0, 500) },
      });
      await prisma.lead.update({ where: { placeId }, data: { lastError: `AMBIGUOUS: ${e.message}`.slice(0, 500) } });
      logger.error({ placeId, messageNumber }, "Send outcome unknown; slot left PENDING for manual review");
      return { status: "FAILED", reason: e.message, scope: "AMBIGUOUS", messageNumber };
    }

    if (e.scope === "NETWORK") {
      // Never reached Meta: release the slot, don't penalise the lead, don't tell the CRM. The run stops.
      await prisma.$transaction([
        prisma.sendLog.update({
          where: { placeId_messageNumber: { placeId, messageNumber } },
          data: { status: "FAILED", error: e.message.slice(0, 500) },
        }),
        prisma.lead.update({ where: { placeId }, data: { lastError: `Network: ${e.message}`.slice(0, 500) } }),
      ]);
      logger.error({ placeId, messageNumber }, e.message);
      return { status: "FAILED", reason: e.message, scope: "NETWORK", messageNumber };
    }

    if (e.scope === "TEMPLATE") {
      // Not the lead's fault: release the slot (so it can be retried), don't count a failure, don't tell the CRM.
      await prisma.$transaction([
        prisma.sendLog.update({
          where: { placeId_messageNumber: { placeId, messageNumber } },
          data: { status: "FAILED", error: e.message.slice(0, 500), errorCode: e.code ?? null },
        }),
        prisma.lead.update({
          where: { placeId },
          data: { lastError: `Waiting for template ${template}: ${e.message}`.slice(0, 500) },
        }),
      ]);
      logger.warn({ placeId, template, code: e.code }, "Template unavailable; lead will wait");
      return { status: "SKIPPED", reason: "TEMPLATE_UNAVAILABLE", template };
    }

    const [, updatedLead] = await prisma.$transaction([
      prisma.sendLog.update({
        where: { placeId_messageNumber: { placeId, messageNumber } },
        data: { status: "FAILED", error: e.message.slice(0, 500), errorCode: e.code ?? null },
      }),
      prisma.lead.update({
        where: { placeId },
        data: {
          failedAttempts: { increment: 1 },
          lastError: `${e.code ?? e.httpStatus ?? "ERR"}: ${e.message}`.slice(0, 500),
          ...(e.scope === "LEAD" ? { isUnreachable: true } : {}),
        },
      }),
    ]);
    notifyLeadGenerator("FAILED", updatedLead, { messageNumber, detail: e.message.slice(0, 200) });
    return { status: "FAILED", reason: e.message, scope: e.scope, messageNumber };
  }

  // Accepted by WhatsApp. Record it atomically; the slot is already ours.
  try {
    const sentAt = new Date();
    const updatedLead = await prisma.$transaction(async (tx) => {
      await tx.sendLog.update({
        where: { placeId_messageNumber: { placeId, messageNumber } },
        data: { status: "SENT", waMessageId, sentAt },
      });
      await tx.lead.updateMany({
        where: { placeId, sentMessageNumber: messageNumber - 1 },
        data: {
          sentMessageNumber: messageNumber,
          isSent: true,
          lastSentAt: sentAt,
          lastError: null,
          failedAttempts: 0,
        },
      });
      return tx.lead.findUniqueOrThrow({ where: { placeId } });
    });

    const tpl = env.TEST_TEMPLATE_OVERRIDE ? undefined : bodyForMessage(env.SENDER_BUSINESS_NAME, messageNumber, lead.serviceType);
    await recordChat({
      placeId,
      direction: "OUTBOUND",
      messageType: "TEMPLATE",
      body: tpl ? renderTemplateBody(tpl, params) : `[template: ${template}]`,
      wamid: waMessageId,
    });
    notifyLeadGenerator("MESSAGE_SENT", updatedLead, { messageNumber, waMessageId });
    const sequenceComplete = messageNumber === TOTAL_MESSAGES;
    if (sequenceComplete) notifyLeadGenerator("SEQUENCE_COMPLETE", updatedLead, { messageNumber });
    return { status: "SENT", messageNumber, waMessageId, sequenceComplete };
  } catch (err) {
    // Message was sent but we couldn't persist it. The slot stays PENDING, so it
    // can never be sent twice; reconcile by hand using the wamid in this log line.
    logger.error({ placeId, messageNumber, waMessageId, err: (err as Error).message }, "SENT but failed to persist; reconcile manually");
    return { status: "SENT", messageNumber, waMessageId, sequenceComplete: messageNumber === TOTAL_MESSAGES };
  }
}

// ---------------------------------------------------------------------------
// Batch run (cron or manual)
// ---------------------------------------------------------------------------

let running = false;
export const isDripRunning = () => running;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RunSummary {
  reportId: string;
  eligible: number;
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
  completed: number;
  aborted: boolean;
  abortReason?: string; // when aborted=false it can carry an informational "TEMPLATES_PENDING: ..." note
  blockedTemplates: string[];
}

export const BATCH_DELAY_MS = 120;

const batches = new Set<Promise<unknown>>();
/** Keeps a handle on a background batch so shutdown can wait for it (and so it can never reject unhandled). */
export function trackBatch(p: Promise<unknown>): void {
  const t = p.catch(() => undefined).finally(() => batches.delete(t));
  batches.add(t);
}
export async function flushBatches(timeoutMs: number): Promise<void> {
  await Promise.race([Promise.allSettled([...batches]), sleep(timeoutMs)]);
}

/**
 * Background worker for POST /api/integration/send-batch. Only the requested leads are processed, each through
 * sendNextMessage() so the UNIQUE(placeId, messageNumber) claim, opt-out checks and error classification all apply.
 * Stops after DAILY_SEND_LIMIT successful sends, and aborts on account-level errors like the cron run does.
 */
export async function runBatchSend(
  reportId: string,
  placeIds: string[],
  opts: { bypassCooldown: boolean },
): Promise<RunSummary> {
  const summary: RunSummary = {
    reportId, eligible: placeIds.length, attempted: 0, sent: 0, failed: 0, skipped: 0, completed: 0, aborted: false, blockedTemplates: [],
  };
  try {
    if (!(await getConfig()).sendingEnabled) {
      summary.aborted = true;
      summary.abortReason = "SENDING_DISABLED: paused from CRM";
      summary.skipped = placeIds.length;
    }
    const blocked = new Set<string>();
    for (const [i, placeId] of placeIds.entries()) {
      if (summary.aborted) break;
      if (summary.sent >= env.DAILY_SEND_LIMIT) {
        summary.skipped += placeIds.length - i;
        summary.abortReason = `DAILY_SEND_LIMIT: stopped after ${env.DAILY_SEND_LIMIT} sends; ${placeIds.length - i} lead(s) not processed`;
        break;
      }
      const outcome = await sendNextMessage(placeId, { bypassCooldown: opts.bypassCooldown });
      if (outcome.status === "SENT") {
        summary.attempted++;
        summary.sent++;
        if (outcome.sequenceComplete) summary.completed++;
      } else if (outcome.status === "SKIPPED") {
        summary.skipped++;
        if (outcome.reason === "TEMPLATE_UNAVAILABLE" && outcome.template) blocked.add(outcome.template);
        continue; // nothing was sent, so no pacing needed
      } else {
        summary.attempted++;
        summary.failed++;
        if (outcome.scope === "GLOBAL" || outcome.scope === "AMBIGUOUS" || outcome.scope === "NETWORK") {
          summary.aborted = true;
          summary.abortReason = `${outcome.scope}: ${outcome.reason}`;
          logger.error({ reason: summary.abortReason, reportId }, "Aborting batch send");
          summary.skipped += placeIds.length - i - 1; // never reached
          break;
        }
      }
      await sleep(BATCH_DELAY_MS);
    }
    summary.blockedTemplates = [...blocked];
    if (blocked.size > 0 && !summary.aborted && !summary.abortReason) {
      summary.abortReason = `TEMPLATES_PENDING: ${[...blocked].join(", ")} (not approved yet; those leads wait)`;
    }
  } catch (err) {
    summary.aborted = true;
    summary.abortReason = `UNEXPECTED: ${(err as Error).message}`;
    logger.error({ err, reportId }, "Batch send crashed");
  } finally {
    await prisma.runReport
      .update({
        where: { id: reportId },
        data: {
          finishedAt: new Date(),
          eligible: summary.eligible, attempted: summary.attempted, sent: summary.sent,
          failed: summary.failed, skipped: summary.skipped, completed: summary.completed,
          aborted: summary.aborted, abortReason: summary.abortReason ?? null,
        },
      })
      .catch((err) => logger.error({ err: (err as Error).message, reportId }, "Could not finalise batch RunReport"));
    logger.info(summary, "Batch send finished");
  }
  return summary;
}

export async function runDailyDrip(trigger: "CRON" | "MANUAL"): Promise<RunSummary | null> {
  // Single-instance guard. The UNIQUE(placeId, messageNumber) constraint is the real
  // safety net if you ever run more than one replica.
  if (running) {
    logger.warn("Drip run requested while one is already running; skipping");
    return null;
  }
  try {
    if (!(await getConfig()).sendingEnabled) {
      logger.warn({ trigger }, "Sending is disabled (paused from CRM); skipping run");
      return null;
    }
  } catch (err) {
    // Database unreachable etc.: skip this run, stay alive, try again at the next tick.
    logger.error({ trigger, err: (err as Error).message }, "Drip run skipped: cannot read settings (is the database reachable?)");
    return null;
  }
  running = true;
  const report = await prisma.runReport.create({ data: { trigger } });
  const summary: RunSummary = {
    reportId: report.id, eligible: 0, attempted: 0, sent: 0, failed: 0, skipped: 0, completed: 0, aborted: false, blockedTemplates: [],
  };

  try {
    const where: Prisma.LeadWhereInput = {
      isInterested: true,
      isUnreachable: false,
      archivedAt: null,
      aiPaused: false,
      awaitingHumanReply: false,
      phone: { not: null },
      sentMessageNumber: { lt: TOTAL_MESSAGES },
      failedAttempts: { lt: env.MAX_FAILED_ATTEMPTS },
      OR: [{ lastSentAt: null }, { lastSentAt: { lte: gapCutoff() } }],
    };
    summary.eligible = await prisma.lead.count({ where });

    // In-progress sequences first so they finish on schedule; new leads use the remaining capacity.
    const batch = await prisma.lead.findMany({
      where,
      select: { placeId: true, sentMessageNumber: true, serviceType: true },
      orderBy: [{ sentMessageNumber: "desc" }, { lastSentAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
      take: env.MAX_SENDS_PER_RUN,
    });
    logger.info({ trigger, eligible: summary.eligible, batch: batch.length }, "Drip run started");

    const blocked = new Set<string>();
    for (const { placeId, sentMessageNumber, serviceType } of batch) {
      // Leads whose next template is known to be unavailable wait without another call to Meta.
      const nextTemplate = env.TEST_TEMPLATE_OVERRIDE ?? templateName(sentMessageNumber + 1, serviceType);
      if (blocked.has(nextTemplate)) {
        summary.skipped++;
        continue;
      }
      const outcome = await sendNextMessage(placeId);
      summary.attempted++;
      if (outcome.status === "SENT") {
        summary.sent++;
        if (outcome.sequenceComplete) summary.completed++;
      } else if (outcome.status === "SKIPPED") {
        summary.skipped++;
        if (outcome.reason === "TEMPLATE_UNAVAILABLE" && outcome.template) blocked.add(outcome.template);
      } else {
        summary.failed++;
        if (outcome.scope === "GLOBAL" || outcome.scope === "AMBIGUOUS" || outcome.scope === "NETWORK") {
          summary.aborted = true;
          summary.abortReason = `${outcome.scope}: ${outcome.reason}`;
          logger.error({ reason: summary.abortReason }, "Aborting drip run");
          break;
        }
      }
      if (env.SEND_DELAY_MS) await sleep(env.SEND_DELAY_MS);
    }
    summary.blockedTemplates = [...blocked];
    if (blocked.size > 0 && !summary.aborted) {
      summary.abortReason = `TEMPLATES_PENDING: ${[...blocked].join(", ")} (not approved yet; those leads wait)`;
      logger.warn({ templates: [...blocked] }, "Some templates are unavailable; affected leads are waiting");
    }
  } catch (err) {
    summary.aborted = true;
    summary.abortReason = `UNEXPECTED: ${(err as Error).message}`;
    logger.error({ err }, "Drip run crashed");
  } finally {
    await prisma.runReport.update({
      where: { id: report.id },
      data: {
        finishedAt: new Date(),
        eligible: summary.eligible, attempted: summary.attempted, sent: summary.sent,
        failed: summary.failed, skipped: summary.skipped, completed: summary.completed,
        aborted: summary.aborted, abortReason: summary.abortReason ?? null,
      },
    });
    running = false;
    logger.info(summary, "Drip run finished");
  }
  return summary;
}