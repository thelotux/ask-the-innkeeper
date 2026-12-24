import type { DocumentVersionFetched, VersionNotifier } from "@modules/documents";
import type { CrawlQueue } from "@modules/sources";
import { Queue } from "bullmq";
import type IORedis from "ioredis";

/**
 * The BullMQ queues and their jobs. They live in `apps` because this is where the modules are wired
 * together: `sources` and `documents` only know their own interfaces (CrawlQueue, VersionNotifier),
 * not BullMQ or the queue names.
 */
export const QUEUE_NAMES = {
  crawl: "crawl",
  ingestion: "ingestion",
  maintenance: "maintenance",
  locations: "locations",
} as const;

export interface CrawlJob {
  crawlRunId: string;
}
export type IngestionJob = DocumentVersionFetched;
/** Extracts a site's locations again: queued when the site's ingestion is finished. */
export interface LocationsJob {
  sourceId: string;
}
/** Periodic worker jobs: the name says which one (see MAINTENANCE_SCHEDULES). */
export type MaintenanceJobName = "recrawl" | "reconcile" | "prune";

export interface Queues {
  crawl: Queue<CrawlJob>;
  ingestion: Queue<IngestionJob>;
  maintenance: Queue;
  locations: Queue<LocationsJob>;
  close(): Promise<void>;
}

/** How long finished jobs stay in Redis for inspection (dashboard, debugging). */
const retention = {
  removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
  removeOnFail: { age: 30 * 24 * 3600 },
};

/**
 * `prefix` separates the queues in Redis (default `bull`, BullMQ's own): tests use their own so
 * they don't touch the development queues. Workers and queues must share the same prefix.
 */
export function createQueues(connection: IORedis, options: { prefix?: string } = {}): Queues {
  const prefix = options.prefix ?? "bull";
  const crawl = new Queue<CrawlJob>(QUEUE_NAMES.crawl, {
    connection,
    prefix,
    // A crawl that failed for a temporary problem (database, storage) is retried later.
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 60_000 },
      ...retention,
    },
  });
  const ingestion = new Queue<IngestionJob>(QUEUE_NAMES.ingestion, {
    connection,
    prefix,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: "exponential", delay: 10_000 },
      ...retention,
    },
  });
  const maintenance = new Queue(QUEUE_NAMES.maintenance, {
    connection,
    prefix,
    // A failed round is not retried: the next round takes care of it.
    defaultJobOptions: {
      attempts: 1,
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 500 },
    },
  });
  const locations = new Queue<LocationsJob>(QUEUE_NAMES.locations, {
    connection,
    prefix,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 30_000 },
      ...retention,
    },
  });
  return {
    crawl,
    ingestion,
    maintenance,
    locations,
    async close() {
      await Promise.all([crawl.close(), ingestion.close(), maintenance.close(), locations.close()]);
    },
  };
}

/** How often the periodic jobs run. */
export const MAINTENANCE_SCHEDULES: Record<MaintenanceJobName, number> = {
  recrawl: 60 * 60 * 1000,
  reconcile: 5 * 60 * 1000,
  prune: 24 * 60 * 60 * 1000,
};

/**
 * Registers the periodic jobs. The scheduler lives in Redis: with several workers each round still
 * runs once, and calling this at startup updates the frequency without creating duplicates.
 */
export async function upsertMaintenanceSchedules(queues: Queues): Promise<void> {
  for (const [name, every] of Object.entries(MAINTENANCE_SCHEDULES)) {
    await queues.maintenance.upsertJobScheduler(name, { every }, { name });
  }
}

/**
 * Queues a job with a deterministic id. If a job with the same id is still waiting or running, it
 * does nothing (it is the same work). If it has already finished (BullMQ keeps finished jobs for a
 * few days and would ignore an existing id), it removes the job and queues it again. This happens
 * when reconciliation finds work in the database that the job never completed.
 */
async function addOrReplaceFinished(
  queue: Queue,
  jobId: string,
  add: () => Promise<unknown>,
  replaceable: readonly string[] = ["completed", "failed"],
): Promise<boolean> {
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (!replaceable.includes(state)) return false;
    await existing.remove();
  }
  await add();
  return true;
}

/** `jobId = crawlRunId`: the same crawl queued twice is still a single job. */
export function crawlQueueOf(queues: Queues): CrawlQueue {
  return {
    async enqueueCrawl({ crawlRunId }) {
      await addOrReplaceFinished(queues.crawl, crawlRunId, () =>
        queues.crawl.add("crawl", { crawlRunId }, { jobId: crawlRunId }),
      );
    },
  };
}

/** `jobId = versionId`: the same version notified twice is still a single job. */
export function ingestionNotifierOf(queues: Queues): VersionNotifier {
  return {
    async versionFetched(event) {
      await addOrReplaceFinished(queues.ingestion, event.versionId, () =>
        queues.ingestion.add("ingest", event, { jobId: event.versionId }),
      );
    },
  };
}

export interface LocationsQueue {
  enqueue(sourceId: string): Promise<void>;
  /**
   * For periodic recovery: doesn't repeat an extraction that failed on every attempt, which would
   * call the model again on each round. Returns whether a job was added.
   */
  recover(sourceId: string): Promise<boolean>;
}

/**
 * `jobId = sourceId`: if the site's extraction is already queued, no second one is added.
 * An extraction already running is not repeated here: if pages finish in the meantime,
 * reconciliation queues another one (see recoverMissedLocations).
 */
export function locationsQueueOf(queues: Queues): LocationsQueue {
  const add = (sourceId: string) =>
    queues.locations.add("extract", { sourceId }, { jobId: sourceId });
  return {
    async enqueue(sourceId) {
      await addOrReplaceFinished(queues.locations, sourceId, () => add(sourceId));
    },
    recover: (sourceId) =>
      addOrReplaceFinished(queues.locations, sourceId, () => add(sourceId), ["completed"]),
  };
}
