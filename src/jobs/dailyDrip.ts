import cron, { type ScheduledTask } from "node-cron";
import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { runDailyDrip } from "../services/sender.js";

export function startDailyJob(): ScheduledTask | null {
  if (!env.CRON_ENABLED) {
    logger.info("Cron disabled (CRON_ENABLED=false)");
    return null;
  }
  if (!cron.validate(env.CRON_SCHEDULE)) {
    throw new Error(`Invalid CRON_SCHEDULE: ${env.CRON_SCHEDULE}`);
  }
  const task = cron.schedule(env.CRON_SCHEDULE, () => void runDailyDrip("CRON").catch((err) => logger.error({ err: (err as Error).message }, "Drip run failed")), {
    timezone: env.CRON_TIMEZONE,
  });
  logger.info({ schedule: env.CRON_SCHEDULE, timezone: env.CRON_TIMEZONE }, "Daily drip job scheduled");
  return task;
}