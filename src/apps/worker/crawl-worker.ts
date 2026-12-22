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
  /** Dove accodare l'estrazione delle sedi quando crawl e ingestion del sito sono finiti. */
  locations: LocationsQueue;
  /** Crawl in parallelo, su siti diversi: ognuno apre il suo Chromium. */
  concurrency?: number;
}

/** Il Worker BullMQ della coda `crawl`: per ogni job esegue `sources.runCrawl`. */
export function createCrawlWorker(deps: CrawlWorkerDeps): Worker<CrawlJob> {
  const httpGet = createHttpTextClient({ userAgent: CRAWLER_USER_AGENT });

  const worker = new Worker<CrawlJob>(
    QUEUE_NAMES.crawl,
    async (job) => {
      const { crawlRunId } = job.data;
      // attemptsMade conta i tentativi già falliti, non quello in corso.
      const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      const log = deps.logger.child({ crawlRunId, attempt: job.attemptsMade + 1 });
      log.info("crawl iniziato");

      const result = await runCrawl(
        {
          db: deps.db,
          documents: deps.documents,
          createFetcher: () => createPlaywrightFetcher({ userAgent: CRAWLER_USER_AGENT }),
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
