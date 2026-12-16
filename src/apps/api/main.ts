import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { createLogger } from "@platform/observability/logger";
import { registerShutdown } from "@platform/process/shutdown";
import { createRedis, pingRedis } from "@platform/queue/redis";
import { buildApi } from "./app";

const env = loadEnv();
const logger = createLogger({ name: "api", level: env.LOG_LEVEL });

const database = createDatabase({
  url: env.DATABASE_URL,
  maxConnections: env.DATABASE_POOL_MAX,
});
const redis = createRedis(env.REDIS_URL, logger);

const app = buildApi({
  logger,
  readinessChecks: {
    database: () => database.ping(),
    redis: () => pingRedis(redis),
  },
});

// Ordine di registrazione = ordine di apertura; la chiusura avviene al contrario:
// prima si smette di accettare richieste, poi si chiudono Redis e database.
registerShutdown(logger, [
  () => database.close(),
  async () => {
    await redis.quit();
  },
  () => app.close(),
]);

await app.listen({ host: env.API_HOST, port: env.API_PORT });
