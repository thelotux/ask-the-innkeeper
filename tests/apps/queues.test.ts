/**
 * Accodamento con jobId deterministico, su Redis vero ma con un prefisso tutto suo.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Worker } from "bullmq";
import IORedis from "ioredis";
import { crawlQueueOf, createQueues, QUEUE_NAMES } from "../../src/apps/queues";

const prefix = `test-${crypto.randomUUID().slice(0, 8)}`;
const connection = new IORedis("redis://127.0.0.1:6379", { maxRetriesPerRequest: null });
const queues = createQueues(connection, { prefix });
const crawlQueue = crawlQueueOf(queues);

afterAll(async () => {
  for (const queue of [queues.crawl, queues.ingestion, queues.maintenance]) {
    await queue.obliterate({ force: true });
  }
  await queues.close();
  await connection.quit();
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

    // Un Worker di prova porta il job a `completed`.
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
