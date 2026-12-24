/** Enqueueing with a deterministic jobId, on a real Redis but with its own prefix. */
import { afterAll, describe, expect, test } from "bun:test";
import { UnrecoverableError, Worker } from "bullmq";
import IORedis from "ioredis";
import {
  crawlQueueOf,
  createQueues,
  locationsQueueOf,
  QUEUE_NAMES,
  upsertMaintenanceSchedules,
} from "../../src/apps/queues";

const prefix = `test-${crypto.randomUUID().slice(0, 8)}`;
const connection = new IORedis("redis://127.0.0.1:6379", { maxRetriesPerRequest: null });
const queues = createQueues(connection, { prefix });
const crawlQueue = crawlQueueOf(queues);

afterAll(async () => {
  for (const queue of [queues.crawl, queues.ingestion, queues.maintenance, queues.locations]) {
    await queue.obliterate({ force: true });
  }
  await queues.close();
  await connection.quit();
});

test("il recupero delle sedi non ripete un'estrazione già fallita", async () => {
  const locations = locationsQueueOf(queues);
  const sourceId = crypto.randomUUID();
  expect(await locations.recover(sourceId)).toBe(true);
  expect(await locations.recover(sourceId)).toBe(false);

  const workerConnection = new IORedis("redis://127.0.0.1:6379", { maxRetriesPerRequest: null });
  const worker = new Worker(
    QUEUE_NAMES.locations,
    async () => {
      throw new UnrecoverableError("modello non disponibile");
    },
    { connection: workerConnection, prefix },
  );
  await new Promise<void>((resolve) => worker.once("failed", () => resolve()));
  await worker.close();
  await workerConnection.quit();

  expect(await locations.recover(sourceId)).toBe(false);
  // New pages are a new reason to try.
  await locations.enqueue(sourceId);
  expect(await (await queues.locations.getJob(sourceId))?.getState()).toBe("waiting");
});

describe("accodamento dei crawl", () => {
  test("lo stesso crawl accodato due volte resta un job", async () => {
    const crawlRunId = crypto.randomUUID();
    await crawlQueue.enqueueCrawl({ crawlRunId });
    await crawlQueue.enqueueCrawl({ crawlRunId });
    expect(await queues.crawl.getJobCounts("waiting")).toEqual({ waiting: 1 });
    await queues.crawl.drain();
  });

  test("un job già concluso con lo stesso id viene sostituito da uno nuovo", async () => {
    const crawlRunId = crypto.randomUUID();
    await crawlQueue.enqueueCrawl({ crawlRunId });

    // A test Worker takes the job to `completed`.
    const workerConnection = new IORedis("redis://127.0.0.1:6379", { maxRetriesPerRequest: null });
    const worker = new Worker(QUEUE_NAMES.crawl, async () => "ok", {
      connection: workerConnection,
      prefix,
    });
    await new Promise<void>((resolve) => worker.once("completed", () => resolve()));
    await worker.close();
    await workerConnection.quit();
    expect(await (await queues.crawl.getJob(crawlRunId))?.getState()).toBe("completed");

    await crawlQueue.enqueueCrawl({ crawlRunId });
    expect(await (await queues.crawl.getJob(crawlRunId))?.getState()).toBe("waiting");
  });
});

test("i lavori periodici: un riavvio non li duplica e non ne sposta l'orario", async () => {
  await upsertMaintenanceSchedules(queues);
  const before = await queues.maintenance.getJobSchedulers();
  await upsertMaintenanceSchedules(queues);
  const after = await queues.maintenance.getJobSchedulers();
  expect(before.map((s) => s.name).sort()).toEqual(["prune", "reconcile", "recrawl"]);
  expect(after.map((s) => [s.name, s.next])).toEqual(before.map((s) => [s.name, s.next]));
});
