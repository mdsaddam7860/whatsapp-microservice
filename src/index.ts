import { env } from "./config/env.js";
import { buildApp } from "./app.js";
import { startDailyJob } from "./jobs/dailyDrip.js";
import { logger } from "./lib/logger.js";
import { prisma } from "./lib/prisma.js";
import { flushNotifications } from "./services/notifier.js";
import { flushBatches } from "./services/sender.js";

// A stray rejected promise (e.g. a brief database outage) must never take the whole service down.
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason instanceof Error ? reason.message : String(reason) }, "Unhandled rejection (service kept running)");
});

async function main() {
  const app = buildApp();
  const job = startDailyJob();

  await app.listen({ port: env.PORT, host: "0.0.0.0" });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down");
    await job?.stop();
    await app.close();
    await flushBatches(20_000); // let a running batch send finish (bounded)
    await flushNotifications();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  logger.fatal({ err }, "Startup failed");
  process.exit(1);
});