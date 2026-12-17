/**
 * Chiede il crawl di un sito da riga di comando: lo aggiunge come `POST /sources` se non c'è,
 * altrimenti accoda un nuovo crawl. Il worker (`bun run dev:worker`) lo esegue.
 *
 * Uso: bun run request-crawl <url> [nome del ristorante]
 */
import {
  createSource,
  normalizeUrl,
  requestCrawl,
  SourceAlreadyExistsError,
} from "@modules/sources";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { createLogger } from "@platform/observability/logger";
import { createRedis } from "@platform/queue/redis";
import { crawlQueueOf, createQueues } from "../src/apps/queues";

const [rawUrl, name] = process.argv.slice(2);
const rootUrl = rawUrl ? normalizeUrl(rawUrl) : null;
if (!rootUrl) {
  console.error("Uso: bun run request-crawl <url> [nome del ristorante]");
  process.exit(1);
}

const env = loadEnv();
const logger = createLogger({ name: "request-crawl", level: env.LOG_LEVEL });
const database = createDatabase({ url: env.DATABASE_URL, maxConnections: 1 });
const redis = createRedis(env.REDIS_URL, logger);
const queues = createQueues(redis);

try {
  const deps = {
    db: database.db,
    queue: crawlQueueOf(queues),
    onWarning: (message: string, error: unknown) => logger.warn({ err: error }, message),
  };
  try {
    const created = await createSource(deps, {
      rootUrl,
      restaurantName: name ?? new URL(rootUrl).hostname,
    });
    console.log(`Sito creato: ${created.sourceId}\nCrawl accodato: ${created.crawlRunId}`);
  } catch (error) {
    if (!(error instanceof SourceAlreadyExistsError)) throw error;
    const result = await requestCrawl(deps, error.sourceId);
    console.log(
      `Sito esistente: ${error.sourceId}\n` +
        `${result.created ? "Crawl accodato" : "Crawl già in coda o in corso"}: ${result.crawlRunId}`,
    );
  }
} finally {
  await queues.close();
  await redis.quit();
  await database.close();
}
