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
// The API needs the queues to enqueue crawls and for the dashboard.
const queues = createQueues(redis);

// The chat needs the OpenRouter key: without it the API still starts, with no chat.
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

// Registration order = opening order; shutdown runs in reverse: stop accepting requests first, then
// close Redis and the database.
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
