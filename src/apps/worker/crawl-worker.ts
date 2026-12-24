import type { DocumentsDeps } from "@modules/documents";
import {
  CRAWLER_USER_AGENT,
  CRAWLER_USER_AGENT_TOKEN,
  createHttpTextClient,
  createPlaywrightFetcher,
  runCrawl,
} from "@modules/sources";
import type { Db } from "@platform/db/client";
import type { Logger } from "@platform/observability/logger";
import { Worker } from "bullmq";
import type IORedis from "ioredis";
import { type CrawlJob, type LocationsQueue, QUEUE_NAMES } from "../queues";
import { enqueueLocationsWhenIdle } from "./locations-trigger";

export interface CrawlWorkerDeps {
  connection: IORedis;
  logger: Logger;
  db: Db;
  documents: DocumentsDeps;
  /** Where to queue location extraction once the site's crawl and ingestion are finished. */
  locations: LocationsQueue;
  /** Proxy that keeps the crawler away from internal addresses (see `startPublicProxy`). */
  proxyUrl: string;
  /** Parallel crawls, on different sites: each opens its own Chromium. */
  concurrency?: number;
}

/** The BullMQ Worker for the `crawl` queue: runs `sources.runCrawl` for each job. */
export function createCrawlWorker(deps: CrawlWorkerDeps): Worker<CrawlJob> {
  const network = { userAgent: CRAWLER_USER_AGENT, proxyUrl: deps.proxyUrl };
  const httpGet = createHttpTextClient(network);

  const worker = new Worker<CrawlJob>(
    QUEUE_NAMES.crawl,
    async (job) => {
      const { crawlRunId } = job.data;
      // attemptsMade counts the attempts that already failed, not the current one.
      const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      const log = deps.logger.child({ crawlRunId, attempt: job.attemptsMade + 1 });
      log.info("crawl iniziato");

      const result = await runCrawl(
        {
          db: deps.db,
          documents: deps.documents,
          createFetcher: () => createPlaywrightFetcher(network),
          httpGet,
          userAgentToken: CRAWLER_USER_AGENT_TOKEN,
        },
        crawlRunId,
        { isLastAttempt },
      );

      if (result.outcome === "completed") {
        const { report, sourceId, ...counts } = result;
        log.info(
          { ...counts, skipped: report.skipped, failures: report.failures.length },
          "crawl completato",
        );
        await enqueueLocationsWhenIdle(deps, sourceId, {
          changed: result.pagesChanged > 0 || result.pagesRemoved > 0,
        });
        return counts;
      }
      log.warn({ reason: result.reason }, `crawl ${result.outcome}`);
      return { outcome: result.outcome, reason: result.reason };
    },
    { connection: deps.connection, concurrency: deps.concurrency ?? 2 },
  );

  worker.on("failed", (job, error) => {
    deps.logger.error(
      { err: error, crawlRunId: job?.data.crawlRunId, attempts: job?.attemptsMade },
      "crawl fallito",
    );
  });
  worker.on("error", (error) => deps.logger.error({ err: error }, "errore del worker crawl"));
  return worker;
}
