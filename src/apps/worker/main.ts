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
 * Processo worker: esegue i job dei moduli.
 * Oggi: crawl dei siti, ingestion delle pagine (pulizia, chunk, embedding, attivazione),
 * estrazione delle sedi dei ristoranti, riscansione periodica e riconciliazione.
 */
const env = loadEnv();
const aiEnv = loadAiEnv();
const embedder = createOpenRouterEmbeddings({
  apiKey: aiEnv.OPENROUTER_API_KEY,
  baseUrl: aiEnv.OPENROUTER_BASE_URL,
  model: aiEnv.EMBEDDING_MODEL,
  dimension: aiEnv.EMBEDDING_DIMENSION,
});
// Ogni PDF trovato dal crawler si trascrive con il modello (vedi ingestion/pdf-transcription).
const pdfReader = createOpenRouterPdfReader({
  apiKey: aiEnv.OPENROUTER_API_KEY,
  baseUrl: aiEnv.OPENROUTER_BASE_URL,
  model: aiEnv.PDF_MODEL,
});
// Le sedi di ogni ristorante le ricava un modello dal testo del sito (vedi extractLocations).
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
// Due connessioni Redis: una per i comandi brevi (accodamento, ping), una per i Worker BullMQ,
// che usano comandi bloccanti e non devono avere il timeout del socket.
const redis = createRedis(env.REDIS_URL, logger);
const blockingRedis = createRedis(env.REDIS_URL, logger, "blocking");

// Il worker non serve a nulla senza database, Redis e storage: se non sono raggiungibili
// entro 10 s si ferma con codice 1, e l'orchestratore dei container lo riavvia.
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
const crawlWorker = createCrawlWorker({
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
  crawlQueue: crawlQueueOf(queues),
  versionNotifier,
});

// Le chiusure avvengono in ordine inverso: prima il Worker (aspetta i crawl in corso),
// poi le code, Redis e infine il database.
registerShutdown(logger, [
  () => database.close(),
  async () => {
    await redis.quit();
  },
  async () => {
    await blockingRedis.quit();
  },
  () => queues.close(),
  () => crawlWorker.close(),
  () => ingestionWorker.close(),
  () => locationsWorker.close(),
  () => maintenanceWorker.close(),
]);

logger.info({ queues: Object.values(QUEUE_NAMES) }, "worker avviato");
