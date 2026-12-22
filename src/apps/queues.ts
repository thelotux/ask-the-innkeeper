import type { DocumentVersionFetched, VersionNotifier } from "@modules/documents";
import type { CrawlQueue } from "@modules/sources";
import { Queue } from "bullmq";
import type IORedis from "ioredis";

/**
 * Le code BullMQ e i loro job. Stanno in `apps` perché sono il punto in cui i moduli vengono
 * collegati: `sources` e `documents` conoscono solo le loro interfacce (CrawlQueue,
 * VersionNotifier), non BullMQ né i nomi delle code.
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
/** Rifare le sedi di un sito: accodato quando l'ingestion del sito è finita. */
export interface LocationsJob {
  sourceId: string;
}
/** Job periodici del worker: il nome dice quale (vedi MAINTENANCE_SCHEDULES). */
export type MaintenanceJobName = "recrawl" | "reconcile";

export interface Queues {
  crawl: Queue<CrawlJob>;
  ingestion: Queue<IngestionJob>;
  maintenance: Queue;
  locations: Queue<LocationsJob>;
  close(): Promise<void>;
}

/** Quanto tenere i job conclusi in Redis, per consultarli (dashboard, debug). */
const retention = {
  removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
  removeOnFail: { age: 30 * 24 * 3600 },
};

/**
 * `prefix` separa le code in Redis (default `bull`, quello di BullMQ): i test ne usano uno
 * loro per non toccare le code di sviluppo. Worker e code devono usare lo stesso prefisso.
 */
export function createQueues(connection: IORedis, options: { prefix?: string } = {}): Queues {
  const prefix = options.prefix ?? "bull";
  const crawl = new Queue<CrawlJob>(QUEUE_NAMES.crawl, {
    connection,
    prefix,
    // Un crawl fallito per un problema temporaneo (database, storage) si ritenta più tardi.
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
    // Un giro fallito non si ritenta: ci pensa il giro successivo.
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

/** Ogni quanto girano i job periodici. */
export const MAINTENANCE_SCHEDULES: Record<MaintenanceJobName, number> = {
  recrawl: 60 * 60 * 1000,
  reconcile: 5 * 60 * 1000,
};

/**
 * Registra i job periodici. Lo scheduler vive in Redis: con più worker ogni giro parte una
 * volta sola, e richiamarlo all'avvio aggiorna la frequenza senza creare doppioni.
 */
export async function upsertMaintenanceSchedules(queues: Queues): Promise<void> {
  for (const [name, every] of Object.entries(MAINTENANCE_SCHEDULES)) {
    await queues.maintenance.upsertJobScheduler(name, { every }, { name });
  }
}

/**
 * Accoda un job con un id deterministico. Se un job con lo stesso id è ancora in coda o in
 * corso non fa nulla (è lo stesso lavoro). Se è già concluso (BullMQ tiene i job finiti per
 * qualche giorno, e un id già presente verrebbe ignorato) lo rimuove e accoda di nuovo:
 * succede quando la riconciliazione trova nel database un lavoro che il job non ha chiuso.
 */
async function addOrReplaceFinished(queue: Queue, jobId: string, add: () => Promise<unknown>) {
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state !== "completed" && state !== "failed") return;
    await existing.remove();
  }
  await add();
}

/** `jobId = crawlRunId`: lo stesso crawl accodato due volte resta un solo job. */
export function crawlQueueOf(queues: Queues): CrawlQueue {
  return {
    async enqueueCrawl({ crawlRunId }) {
      await addOrReplaceFinished(queues.crawl, crawlRunId, () =>
        queues.crawl.add("crawl", { crawlRunId }, { jobId: crawlRunId }),
      );
    },
  };
}

/** `jobId = versionId`: la stessa versione notificata due volte resta un solo job. */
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
}

/**
 * `jobId = sourceId`: se l'estrazione del sito è già in coda, non se ne accoda un'altra.
 * Un'estrazione già in corso non si ripete: le pagine finite nel frattempo hanno già la sede
 * assegnata con le sedi note, e il crawl successivo rifà tutto.
 */
export function locationsQueueOf(queues: Queues): LocationsQueue {
  return {
    async enqueue(sourceId) {
      await addOrReplaceFinished(queues.locations, sourceId, () =>
        queues.locations.add("extract", { sourceId }, { jobId: sourceId }),
      );
    },
  };
}
