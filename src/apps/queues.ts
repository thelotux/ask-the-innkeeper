import type { DocumentVersionFetched, VersionNotifier } from "@modules/documents";
import type { CrawlQueue } from "@modules/sources";
import { Queue } from "bullmq";
import type IORedis from "ioredis";

/**
 * Le code BullMQ e i loro job. Stanno in `apps` perché sono il punto in cui i moduli vengono
 * collegati: `sources` e `documents` conoscono solo le loro interfacce (CrawlQueue,
 * VersionNotifier), non BullMQ né i nomi delle code.
 */
export const QUEUE_NAMES = { crawl: "crawl", ingestion: "ingestion" } as const;

export interface CrawlJob {
  crawlRunId: string;
}
export type IngestionJob = DocumentVersionFetched;

export interface Queues {
  crawl: Queue<CrawlJob>;
  ingestion: Queue<IngestionJob>;
  close(): Promise<void>;
}

/** Quanto tenere i job conclusi in Redis, per consultarli (dashboard, debug). */
const retention = {
  removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
  removeOnFail: { age: 30 * 24 * 3600 },
};

export function createQueues(connection: IORedis): Queues {
  const crawl = new Queue<CrawlJob>(QUEUE_NAMES.crawl, {
    connection,
    // Un crawl fallito per un problema temporaneo (database, storage) si ritenta più tardi.
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 60_000 },
      ...retention,
    },
  });
  const ingestion = new Queue<IngestionJob>(QUEUE_NAMES.ingestion, {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: "exponential", delay: 10_000 },
      ...retention,
    },
  });
  return {
    crawl,
    ingestion,
    async close() {
      await Promise.all([crawl.close(), ingestion.close()]);
    },
  };
}

/** `jobId = crawlRunId`: lo stesso crawl accodato due volte resta un solo job. */
export function crawlQueueOf(queues: Queues): CrawlQueue {
  return {
    async enqueueCrawl({ crawlRunId }) {
      await queues.crawl.add("crawl", { crawlRunId }, { jobId: crawlRunId });
    },
  };
}

/** `jobId = versionId`: la stessa versione notificata due volte resta un solo job. */
export function ingestionNotifierOf(queues: Queues): VersionNotifier {
  return {
    async versionFetched(event) {
      await queues.ingestion.add("ingest", event, { jobId: event.versionId });
    },
  };
}
