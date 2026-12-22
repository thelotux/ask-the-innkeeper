import { type ExtractLocationsDeps, extractLocations } from "@modules/ingestion";
import type { Logger } from "@platform/observability/logger";
import { Worker } from "bullmq";
import type IORedis from "ioredis";
import { type LocationsJob, QUEUE_NAMES } from "../queues";

export interface LocationsWorkerDeps extends ExtractLocationsDeps {
  connection: IORedis;
  logger: Logger;
}

/** Il Worker della coda `locations`: ricava le sedi di un sito e le assegna ai chunk. */
export function createLocationsWorker(deps: LocationsWorkerDeps): Worker<LocationsJob> {
  const worker = new Worker<LocationsJob>(
    QUEUE_NAMES.locations,
    async (job) => {
      const log = deps.logger.child({ sourceId: job.data.sourceId, attempt: job.attemptsMade + 1 });
      const result = await extractLocations({ db: deps.db, llm: deps.llm }, job.data.sourceId);
      if (result.outcome === "done") {
        log.info(
          {
            model: deps.llm.model,
            locations: result.locations.map((l) => `${l.name} (${l.city})`),
            assignedChunks: result.assignedChunks,
            totalChunks: result.totalChunks,
            ...(result.usage ? { usage: result.usage } : {}),
          },
          "sedi estratte",
        );
      } else log.warn({ reason: result.reason }, "estrazione sedi saltata");
      return result.outcome === "done"
        ? { locations: result.locations.length, assignedChunks: result.assignedChunks }
        : result;
    },
    // Una alla volta: è un job raro e ogni estrazione è una chiamata al modello.
    { connection: deps.connection, concurrency: 1 },
  );
  worker.on("failed", (job, error) => {
    deps.logger.error(
      { err: error, sourceId: job?.data.sourceId, attempts: job?.attemptsMade },
      "estrazione sedi fallita",
    );
  });
  worker.on("error", (error) => deps.logger.error({ err: error }, "errore del worker sedi"));
  return worker;
}
