import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { createLogger } from "@platform/observability/logger";
import { registerShutdown } from "@platform/process/shutdown";
import { withTimeout } from "@platform/process/with-timeout";
import { createRedis, pingRedis } from "@platform/queue/redis";

/**
 * Processo worker: registra i job handler dei moduli su BullMQ.
 * I job (relay dell'outbox, crawl, ingestion) si aggiungono nei passi successivi di M2.
 */
const env = loadEnv();
const logger = createLogger({ name: "worker", level: env.LOG_LEVEL });

const database = createDatabase({
  url: env.DATABASE_URL,
  maxConnections: env.DATABASE_POOL_MAX,
});
const redis = createRedis(env.REDIS_URL, logger);

// Il worker non serve a nulla senza database e Redis: se non sono raggiungibili entro 10 s
// si ferma con codice 1, e l'orchestratore dei container lo riavvia.
try {
  await withTimeout(() => database.ping(), 10_000, "database");
  await withTimeout(() => pingRedis(redis), 10_000, "redis");
} catch (error) {
  logger.fatal({ err: error }, "dipendenze non raggiungibili all'avvio");
  redis.disconnect();
  await database.close();
  process.exit(1);
}

registerShutdown(logger, [
  () => database.close(),
  async () => {
    await redis.quit();
  },
]);

logger.info("worker avviato; nessun job registrato per ora");
