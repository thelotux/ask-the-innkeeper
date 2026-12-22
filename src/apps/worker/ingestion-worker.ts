import { type IngestionDeps, ingestVersion } from "@modules/ingestion";
import type { Logger } from "@platform/observability/logger";
import { Worker } from "bullmq";
import type IORedis from "ioredis";
import { type IngestionJob, type LocationsQueue, QUEUE_NAMES } from "../queues";
import { enqueueLocationsWhenIdle } from "./locations-trigger";

export interface IngestionWorkerDeps extends IngestionDeps {
  connection: IORedis;
  logger: Logger;
  /** Dove accodare l'estrazione delle sedi quando crawl e ingestion del sito sono finiti. */
  locations: LocationsQueue;
  /** Pagine elaborate in parallelo: il limite tiene basse le chiamate parallele agli embedding. */
  concurrency?: number;
}

/** Il Worker BullMQ della coda `ingestion`: per ogni job esegue `ingestion.ingestVersion`. */
export function createIngestionWorker(deps: IngestionWorkerDeps): Worker<IngestionJob> {
  const worker = new Worker<IngestionJob>(
    QUEUE_NAMES.ingestion,
    async (job) => {
      const { versionId } = job.data;
      // attemptsMade conta i tentativi già falliti, non quello in corso.
      const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      const log = deps.logger.child({ versionId, attempt: job.attemptsMade + 1 });

      const result = await ingestVersion(
        {
          db: deps.db,
          storage: deps.storage,
          embedder: deps.embedder,
          pdfReader: deps.pdfReader,
          log,
        },
        versionId,
        { isLastAttempt },
      );
      if (result.outcome === "active") {
        const { outcome: _, ...counts } = result;
        log.info(counts, "pagina indicizzata");
      } else log.warn({ reason: result.reason }, `ingestion ${result.outcome}`);
      if (result.outcome !== "skipped") {
        await enqueueLocationsWhenIdle(deps, job.data.sourceId, { changed: true });
      }
      return result;
    },
    { connection: deps.connection, concurrency: deps.concurrency ?? 4 },
  );

  worker.on("failed", (job, error) => {
    deps.logger.error(
      { err: error, versionId: job?.data.versionId, attempts: job?.attemptsMade },
      "ingestion fallita",
    );
  });
  worker.on("error", (error) => deps.logger.error({ err: error }, "errore del worker ingestion"));
  return worker;
}
