import { startPublicProxy } from "@modules/sources";
import { createOpenRouterEmbeddings, loadAiEnv } from "@platform/ai/embeddings";
import { createOpenRouterLlm } from "@platform/ai/llm";
import { createOpenRouterPdfReader } from "@platform/ai/pdf-reader";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { createLogger } from "@platform/observability/logger";
import { registerShutdown } from "@platform/process/shutdown";
import { withTimeout } from "@platform/process/with-timeout";
import { createRedis, pingRedis } from "@platform/queue/redis";
import {
  createSupabaseFileStorage,
  type FileStorage,
  loadStorageEnv,
} from "@platform/storage/file-storage";
import {
  crawlQueueOf,
  createQueues,
  ingestionNotifierOf,
  locationsQueueOf,
  QUEUE_NAMES,
  upsertMaintenanceSchedules,
} from "../queues";
import { createCrawlWorker } from "./crawl-worker";
import { createIngestionWorker } from "./ingestion-worker";
import { createLocationsWorker } from "./locations-worker";
import { createMaintenanceWorker } from "./maintenance-worker";

/**
 * Worker process: runs the modules' jobs.
 * Site crawls, page ingestion (cleaning, chunks, embeddings, activation), restaurant location
 * extraction, periodic recrawls, reconciliation and the clean-up of old versions.
 */
const env = loadEnv();
const aiEnv = loadAiEnv();
const embedder = createOpenRouterEmbeddings({
  apiKey: aiEnv.OPENROUTER_API_KEY,
  baseUrl: aiEnv.OPENROUTER_BASE_URL,
  model: aiEnv.EMBEDDING_MODEL,
  dimension: aiEnv.EMBEDDING_DIMENSION,
});
// Every PDF the crawler finds is transcribed by the model (see ingestion/pdf-transcription).
const pdfReader = createOpenRouterPdfReader({
  apiKey: aiEnv.OPENROUTER_API_KEY,
  baseUrl: aiEnv.OPENROUTER_BASE_URL,
  model: aiEnv.PDF_MODEL,
});
// A model extracts each restaurant's locations from the site's text (see extractLocations).
const locationLlm = createOpenRouterLlm({
  apiKey: aiEnv.OPENROUTER_API_KEY,
  baseUrl: aiEnv.OPENROUTER_BASE_URL,
  model: aiEnv.LOCATION_MODEL,
});
const logger = createLogger({ name: "worker", level: env.LOG_LEVEL });

const database = createDatabase({
  url: env.DATABASE_URL,
  maxConnections: env.DATABASE_POOL_MAX,
});
// Two Redis connections: one for short commands (enqueueing, ping), one for the BullMQ Workers,
// which use blocking commands and must not have the socket timeout.
const redis = createRedis(env.REDIS_URL, logger);
const blockingRedis = createRedis(env.REDIS_URL, logger, "blocking");

// The worker is useless without the database, Redis and storage: if they are unreachable for 10 s
// it exits with code 1, and the container orchestrator restarts it.
let storage: FileStorage;
try {
  await withTimeout(() => database.ping(), 10_000, "database");
  await withTimeout(() => pingRedis(redis), 10_000, "redis");
  storage = await withTimeout(() => createSupabaseFileStorage(loadStorageEnv()), 10_000, "storage");
} catch (error) {
  logger.fatal({ err: error }, "dipendenze non raggiungibili all'avvio");
  redis.disconnect();
  blockingRedis.disconnect();
  await database.close();
  process.exit(1);
}

const queues = createQueues(redis);
const versionNotifier = ingestionNotifierOf(queues);
const locations = locationsQueueOf(queues);
const crawlProxy = await startPublicProxy();
const crawlWorker = createCrawlWorker({
  proxyUrl: crawlProxy.url,
  connection: blockingRedis,
  logger,
  db: database.db,
  documents: {
    db: database.db,
    storage,
    notifier: versionNotifier,
    onWarning: (message, error) => logger.warn({ err: error }, message),
  },
  locations,
});

const ingestionWorker = createIngestionWorker({
  connection: blockingRedis,
  logger,
  db: database.db,
  storage,
  embedder,
  pdfReader,
  locations,
});

const locationsWorker = createLocationsWorker({
  connection: blockingRedis,
  logger,
  db: database.db,
  llm: locationLlm,
});

await upsertMaintenanceSchedules(queues);
const maintenanceWorker = createMaintenanceWorker({
  connection: blockingRedis,
  logger,
  db: database.db,
  storage,
  crawlQueue: crawlQueueOf(queues),
  versionNotifier,
  locations,
});

// Shutdown runs in reverse order: the Workers first (waiting for running crawls), then the queues,
// Redis and finally the database.
registerShutdown(logger, [
  () => database.close(),
  async () => {
    await redis.quit();
  },
  async () => {
    await blockingRedis.quit();
  },
  () => queues.close(),
  () => crawlProxy.close(),
  () => crawlWorker.close(),
  () => ingestionWorker.close(),
  () => locationsWorker.close(),
  () => maintenanceWorker.close(),
]);

logger.info({ queues: Object.values(QUEUE_NAMES) }, "worker avviato");
