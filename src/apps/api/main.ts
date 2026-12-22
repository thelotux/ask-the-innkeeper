import { createOpenRouterEmbeddings, loadAiEnv } from "@platform/ai/embeddings";
import { createOpenRouterLlm } from "@platform/ai/llm";
import { createOpenRouterRerank } from "@platform/ai/rerank";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { createLogger } from "@platform/observability/logger";
import { registerShutdown } from "@platform/process/shutdown";
import { createRedis, pingRedis } from "@platform/queue/redis";
import { crawlQueueOf, createQueues } from "../queues";
import { buildApi } from "./app";

const env = loadEnv();
const logger = createLogger({ name: "api", level: env.LOG_LEVEL });

const database = createDatabase({
  url: env.DATABASE_URL,
  maxConnections: env.DATABASE_POOL_MAX,
});
const redis = createRedis(env.REDIS_URL, logger);
// Le code servono all'API per accodare i crawl e per la dashboard.
const queues = createQueues(redis);

// La chat c'è solo con la chiave di OpenRouter: senza, l'API parte lo stesso, senza chat.
const chat = (() => {
  if (!process.env.OPENROUTER_API_KEY) {
    logger.warn("OPENROUTER_API_KEY assente: rotte della chat non montate");
    return undefined;
  }
  const ai = loadAiEnv();
  const common = { apiKey: ai.OPENROUTER_API_KEY, baseUrl: ai.OPENROUTER_BASE_URL };
  return {
    db: database.db,
    embedder: createOpenRouterEmbeddings({
      ...common,
      model: ai.EMBEDDING_MODEL,
      dimension: ai.EMBEDDING_DIMENSION,
    }),
    reranker: createOpenRouterRerank({ ...common, model: ai.RERANK_MODEL }),
    rewriter: createOpenRouterLlm({ ...common, model: ai.REWRITE_MODEL }),
    answerer: createOpenRouterLlm({ ...common, model: ai.ANSWER_MODEL }),
    onWarning: (message: string, error: unknown) => logger.warn({ err: error }, message),
  };
})();

const app = buildApi({
  logger,
  readinessChecks: {
    database: () => database.ping(),
    redis: () => pingRedis(redis),
  },
  ...(env.ADMIN_API_TOKEN ? { adminToken: env.ADMIN_API_TOKEN } : {}),
  ...(chat ? { chat } : {}),
  sources: {
    db: database.db,
    queue: crawlQueueOf(queues),
    onWarning: (message, error) => logger.warn({ err: error }, message),
  },
  ...(env.BULL_BOARD_ENABLED && env.BULL_BOARD_USERNAME && env.BULL_BOARD_PASSWORD
    ? {
        bullBoard: {
          queues: [queues.crawl, queues.ingestion, queues.locations, queues.maintenance],
          username: env.BULL_BOARD_USERNAME,
          password: env.BULL_BOARD_PASSWORD,
        },
      }
    : {}),
});

// Ordine di registrazione = ordine di apertura; la chiusura avviene al contrario:
// prima si smette di accettare richieste, poi si chiudono Redis e database.
registerShutdown(logger, [
  () => database.close(),
  async () => {
    await redis.quit();
  },
  async () => {
    await queues.close();
  },
  () => app.close(),
]);

await app.listen({ host: env.API_HOST, port: env.API_PORT });
