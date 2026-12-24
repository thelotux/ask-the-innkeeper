import { failStaleStreamingMessages } from "@modules/chat";
import { pruneOldVersions, renotifyStaleVersions, type VersionNotifier } from "@modules/documents";
import { type CrawlQueue, reconcileCrawls, requestDueRecrawls } from "@modules/sources";
import type { Db } from "@platform/db/client";
import type { Logger } from "@platform/observability/logger";
import type { FileStorage } from "@platform/storage/file-storage";
import { Worker } from "bullmq";
import type IORedis from "ioredis";
import { type LocationsQueue, type MaintenanceJobName, QUEUE_NAMES } from "../queues";
import { recoverMissedLocations } from "./locations-trigger";

export interface MaintenanceWorkerDeps {
  connection: IORedis;
  logger: Logger;
  db: Db;
  storage: FileStorage;
  crawlQueue: CrawlQueue;
  versionNotifier: VersionNotifier;
  locations: Pick<LocationsQueue, "recover">;
}

/** Runs one round of a periodic job. Kept apart from the Worker so tests can call it. */
export async function runMaintenance(
  name: MaintenanceJobName,
  deps: Omit<MaintenanceWorkerDeps, "connection">,
) {
  const onWarning = (message: string, error: unknown) => deps.logger.warn({ err: error }, message);
  switch (name) {
    case "recrawl": {
      const crawlRunIds = await requestDueRecrawls({
        db: deps.db,
        queue: deps.crawlQueue,
        onWarning,
      });
      return { recrawls: crawlRunIds.length };
    }
    case "reconcile": {
      const crawls = await reconcileCrawls({ db: deps.db, queue: deps.crawlQueue, onWarning });
      const versions = await renotifyStaleVersions({
        db: deps.db,
        notifier: deps.versionNotifier,
        onWarning,
      });
      // Chat answers left in `streaming` by an API crash become `failed`.
      const messagesFailed = await failStaleStreamingMessages(deps.db);
      const locationsRequeued = await recoverMissedLocations(deps);
      return {
        crawlsFailed: crawls.failed.length,
        crawlsRequeued: crawls.requeued.length,
        versionsRenotified: versions.length,
        messagesFailed,
        locationsRequeued,
      };
    }
    case "prune":
      return {
        versionsDeleted: await pruneOldVersions({ db: deps.db, storage: deps.storage, onWarning }),
      };
  }
}

/** The Worker for the `maintenance` queue: one job at a time, the job name says what to do. */
export function createMaintenanceWorker(deps: MaintenanceWorkerDeps): Worker {
  const worker = new Worker(
    QUEUE_NAMES.maintenance,
    async (job) => {
      const result = await runMaintenance(job.name as MaintenanceJobName, deps);
      // Log only when something happened: an empty round every 5 minutes is noise.
      if (Object.values(result).some((count) => count > 0)) {
        deps.logger.info({ job: job.name, ...result }, "manutenzione eseguita");
      }
      return result;
    },
    { connection: deps.connection, concurrency: 1 },
  );
  worker.on("failed", (job, error) =>
    deps.logger.error({ err: error, job: job?.name }, "manutenzione fallita"),
  );
  worker.on("error", (error) =>
    deps.logger.error({ err: error }, "errore del worker manutenzione"),
  );
  return worker;
}
