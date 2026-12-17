import { failStaleStreamingMessages } from "@modules/chat";
import { renotifyStaleVersions, type VersionNotifier } from "@modules/documents";
import { type CrawlQueue, reconcileCrawls, requestDueRecrawls } from "@modules/sources";
import type { Db } from "@platform/db/client";
import type { Logger } from "@platform/observability/logger";
import { Worker } from "bullmq";
import type IORedis from "ioredis";
import { type MaintenanceJobName, QUEUE_NAMES } from "../queues";

export interface MaintenanceWorkerDeps {
  connection: IORedis;
  logger: Logger;
  db: Db;
  crawlQueue: CrawlQueue;
  versionNotifier: VersionNotifier;
}

/** Esegue un giro di un job periodico. Separato dal Worker per poterlo provare nei test. */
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
      // Risposte della chat rimaste `streaming` per un crash dell'API: diventano `failed`.
      const messagesFailed = await failStaleStreamingMessages(deps.db);
      return {
        crawlsFailed: crawls.failed.length,
        crawlsRequeued: crawls.requeued.length,
        versionsRenotified: versions.length,
        messagesFailed,
      };
    }
  }
}

/** Il Worker della coda `maintenance`: un job alla volta, il nome del job dice cosa fare. */
export function createMaintenanceWorker(deps: MaintenanceWorkerDeps): Worker {
  const worker = new Worker(
    QUEUE_NAMES.maintenance,
    async (job) => {
      const result = await runMaintenance(job.name as MaintenanceJobName, deps);
      // Si logga solo quando è successo qualcosa: un giro a vuoto ogni 5 minuti è rumore.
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
