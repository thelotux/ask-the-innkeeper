/**
 * Riscansione periodica e riconciliazione sul database locale vero. Le date si spostano
 * all'indietro con SQL, invece di aspettare; la coda è finta e registra i job.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { renotifyStaleVersions } from "@modules/documents";
import { documents, documentVersions } from "@modules/documents/infra/schema";
import { reconcileCrawls, requestDueRecrawls, runCrawl } from "@modules/sources";
import { crawlRuns, sources } from "@modules/sources/infra/schema";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { eq, inArray, sql } from "drizzle-orm";

const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: 4 });
const db = database.db;
const enqueued: string[] = [];
const queue = {
  enqueueCrawl: async ({ crawlRunId }: { crawlRunId: string }) => void enqueued.push(crawlRunId),
};
const created: string[] = [];

afterEach(async () => {
  enqueued.length = 0;
  if (created.length) await db.delete(sources).where(inArray(sources.id, created));
  created.length = 0;
});

afterAll(async () => {
  await database.close();
});

type RunStatus = "queued" | "running" | "completed" | "failed";

/** Un sito con un crawl nello stato dato, iniziato/finito `hoursAgo` ore fa. */
async function siteWithRun(
  status: RunStatus,
  hoursAgo: number,
  site: { intervalHours?: number; paused?: boolean } = {},
) {
  const [source] = await db
    .insert(sources)
    .values({
      restaurantName: "Prova",
      rootUrl: `https://test-${crypto.randomUUID().slice(0, 8)}.example/`,
      status: site.paused ? "paused" : "active",
      ...(site.intervalHours ? { crawlIntervalHours: site.intervalHours } : {}),
    })
    .returning({ id: sources.id });
  if (!source) throw new Error("sito non creato");
  created.push(source.id);
  const when = sql`now() - make_interval(secs => ${hoursAgo * 3600})`;
  const [run] = await db
    .insert(crawlRuns)
    .values({
      sourceId: source.id,
      status,
      createdAt: when,
      ...(status !== "queued" ? { startedAt: when } : {}),
      ...(status === "completed" || status === "failed" ? { finishedAt: when } : {}),
    })
    .returning({ id: crawlRuns.id });
  if (!run) throw new Error("crawl non creato");
  return { sourceId: source.id, crawlRunId: run.id };
}

async function runsOf(sourceId: string) {
  return db.select().from(crawlRuns).where(eq(crawlRuns.sourceId, sourceId));
}

describe("riscansione periodica", () => {
  test("riscansiona solo i siti scaduti, secondo l'esito dell'ultimo crawl", async () => {
    const due = [
      await siteWithRun("completed", 8 * 24), // una settimana è passata
      await siteWithRun("failed", 25), // fallito da più di 24 ore
      await siteWithRun("failed", 2, { intervalHours: 1 }), // intervallo più corto di 24 ore
    ];
    const notDue = [
      await siteWithRun("completed", 24), // crawl di ieri
      await siteWithRun("failed", 2), // fallito da poco: si aspettano 24 ore
      await siteWithRun("completed", 8 * 24, { paused: true }), // sito in pausa
      await siteWithRun("queued", 0), // crawl già in coda
      await siteWithRun("running", 0.5), // crawl in corso
    ];

    const crawlRunIds = await requestDueRecrawls({ db, queue });

    for (const site of due) {
      const runs = await runsOf(site.sourceId);
      expect(runs).toHaveLength(2);
      const fresh = runs.find((r) => r.id !== site.crawlRunId);
      expect(fresh?.status).toBe("queued");
      expect(crawlRunIds).toContain(fresh?.id ?? "");
      expect(enqueued).toContain(fresh?.id ?? "");
    }
    for (const site of notDue) {
      expect(await runsOf(site.sourceId)).toHaveLength(1);
    }
  });

  test("un secondo giro subito dopo non accoda di nuovo gli stessi siti", async () => {
    const site = await siteWithRun("completed", 8 * 24);
    await requestDueRecrawls({ db, queue });
    await requestDueRecrawls({ db, queue });
    expect(await runsOf(site.sourceId)).toHaveLength(2);
  });
});

describe("riconciliazione dei crawl", () => {
  test("running da più di un'ora diventa failed; quello recente resta", async () => {
    const stuck = await siteWithRun("running", 2);
    const recent = await siteWithRun("running", 0.5);

    const result = await reconcileCrawls({ db, queue });

    expect(result.failed).toContain(stuck.crawlRunId);
    expect(result.failed).not.toContain(recent.crawlRunId);
    const [run] = await runsOf(stuck.sourceId);
    expect(run?.status).toBe("failed");
    expect(run?.finishedAt).not.toBeNull();
    expect(run?.error).toContain("bloccato");
    expect((await runsOf(recent.sourceId))[0]?.status).toBe("running");
  });

  test("il job di un crawl chiuso come bloccato non lo riapre", async () => {
    const stuck = await siteWithRun("running", 2);
    await reconcileCrawls({ db, queue });
    const result = await runCrawl(
      {
        db,
        documents: { db, storage: {} as never, notifier: { versionFetched: async () => {} } },
        createFetcher: async () => {
          throw new Error("non deve partire");
        },
        httpGet: async () => {
          throw new Error("non deve partire");
        },
        userAgentToken: "test",
      },
      stuck.crawlRunId,
      { isLastAttempt: true },
    );
    expect(result.outcome).toBe("skipped");
    expect((await runsOf(stuck.sourceId))[0]?.status).toBe("failed");
  });

  test("queued da più di 10 minuti si riaccoda; quello recente no", async () => {
    const stale = await siteWithRun("queued", 0.5);
    const fresh = await siteWithRun("queued", 0.05);

    const result = await reconcileCrawls({ db, queue });

    expect(result.requeued).toContain(stale.crawlRunId);
    expect(enqueued).toContain(stale.crawlRunId);
    expect(enqueued).not.toContain(fresh.crawlRunId);
  });
});

describe("riconciliazione delle versioni", () => {
  test("una versione fetched da più di 10 minuti si rinotifica; quella recente no", async () => {
    const { sourceId } = await siteWithRun("completed", 1);
    const [doc] = await db
      .insert(documents)
      .values({ sourceId, url: "https://x.example/menu" })
      .returning({ id: documents.id });
    if (!doc) throw new Error("pagina non creata");
    const version = (minutesAgo: number, n: number) => ({
      documentId: doc.id,
      sourceId,
      versionNumber: n,
      contentHash: `h${n}`,
      storageKey: `${sourceId}/v${n}.html`,
      contentType: "text/html",
      httpStatus: 200,
      fetchedAt: new Date(),
      createdAt: sql`now() - make_interval(mins => ${minutesAgo})`,
    });
    const [stale, recent] = await db
      .insert(documentVersions)
      .values([version(20, 1), version(1, 2)])
      .returning({ id: documentVersions.id });

    const events: string[] = [];
    const renotified = await renotifyStaleVersions({
      db,
      notifier: { versionFetched: async (e) => void events.push(e.versionId) },
    });

    expect(renotified).toContain(stale?.id ?? "");
    expect(events).toContain(stale?.id ?? "");
    expect(events).not.toContain(recent?.id ?? "");
  });
});
