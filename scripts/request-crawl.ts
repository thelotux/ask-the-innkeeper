/**
 * Chiede il crawl di un sito, come farà l'API `POST /sources` (che ancora non c'è):
 * crea il sito se non esiste e accoda il crawl. Il worker (`bun run dev:worker`) lo esegue.
 *
 * Uso: bun run request-crawl <url> [nome del ristorante]
 */
import { normalizeUrl, requestCrawl } from "@modules/sources";
import { sources } from "@modules/sources/infra/schema";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { createLogger } from "@platform/observability/logger";
import { createRedis } from "@platform/queue/redis";
import { eq } from "drizzle-orm";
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
  const db = database.db;
  const [existing] = await db.select().from(sources).where(eq(sources.rootUrl, rootUrl));
  const source =
    existing ??
    (
      await db
        .insert(sources)
        .values({ rootUrl, restaurantName: name ?? new URL(rootUrl).hostname })
        .returning()
    )[0];
  if (!source) throw new Error("sito non creato");

  const result = await requestCrawl(
    {
      db,
      queue: crawlQueueOf(queues),
      onWarning: (message, error) => logger.warn({ err: error }, message),
    },
    source.id,
  );
  console.log(
    `${existing ? "Sito esistente" : "Sito creato"}: ${source.restaurantName} (${source.id})\n` +
      `${result.created ? "Crawl accodato" : "Crawl già in coda o in corso"}: ${result.crawlRunId}`,
  );
} finally {
  await queues.close();
  await redis.quit();
  await database.close();
}
