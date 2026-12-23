/**
 * Integration test of the sources → documents link: crawl request and execution, with a real
 * Chromium, a locally served site, and local Postgres and Supabase Storage.
 * The queue is fake (it records the jobs): BullMQ is only wired in apps/worker.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type DocumentVersionFetched, noopVersionNotifier } from "@modules/documents";
import { documents, documentVersions } from "@modules/documents/infra/schema";
import {
  CRAWLER_USER_AGENT,
  CRAWLER_USER_AGENT_TOKEN,
  createHttpTextClient,
  createPlaywrightFetcher,
  type RunCrawlDeps,
  requestCrawl,
  runCrawl,
} from "@modules/sources";
import { crawlRuns, sources } from "@modules/sources/infra/schema";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import {
  createSupabaseFileStorage,
  type FileStorage,
  loadStorageEnv,
} from "@platform/storage/file-storage";
import { eq, inArray } from "drizzle-orm";

const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: 4 });
const db = database.db;
let storage: FileStorage;
let server: Server;
let base = "";
const createdSources: string[] = [];

/** The test site can be changed between one crawl and the next. */
const site = {
  menu: "Carbonara 12 €",
  hasEvents: true,
  robotsStatus: 200,
  menuStatus: 200,
};

beforeAll(async () => {
  storage = await createSupabaseFileStorage(loadStorageEnv());
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const html = (body: string) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<html><head><title>Trattoria</title></head><body>${body}</body></html>`);
    };
    if (path === "/robots.txt") {
      res.writeHead(site.robotsStatus, { "content-type": "text/plain" });
      res.end("User-agent: *\nAllow: /\n");
    } else if (path === "/") {
      html(`<a href="/menu">Menu</a>${site.hasEvents ? '<a href="/eventi">Eventi</a>' : ""}`);
    } else if (path === "/menu" && site.menuStatus !== 200) {
      res.writeHead(site.menuStatus);
      res.end();
    } else if (path === "/menu") {
      html(`<p>${site.menu}</p><a href="/menu/pesce">Pesce</a>`);
    } else if (path === "/menu/pesce") {
      html("<p>Frittura 15 €</p>");
    } else if (path === "/eventi" && site.hasEvents) {
      html("<p>Serata jazz</p>");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  site.menu = "Carbonara 12 €";
  site.hasEvents = true;
  site.robotsStatus = 200;
  site.menuStatus = 200;
  if (createdSources.length === 0) return;
  const keys = await db
    .select({ key: documentVersions.storageKey })
    .from(documentVersions)
    .where(inArray(documentVersions.sourceId, createdSources));
  await storage.remove(keys.map((k) => k.key));
  await db.delete(sources).where(inArray(sources.id, createdSources));
  createdSources.length = 0;
});

afterAll(async () => {
  server?.close();
  await database.close();
});

async function newSource(): Promise<string> {
  // Each test has its own site: the server is the same, but a parameter tells them apart.
  const [source] = await db
    .insert(sources)
    .values({ restaurantName: "Trattoria", rootUrl: `${base}/?t=${crypto.randomUUID()}` })
    .returning({ id: sources.id });
  if (!source) throw new Error("sito non creato");
  createdSources.push(source.id);
  return source.id;
}

function crawlDeps(events: DocumentVersionFetched[] = []): RunCrawlDeps {
  return {
    db,
    documents: {
      db,
      storage,
      notifier: {
        async versionFetched(event) {
          events.push(event);
        },
      },
    },
    createFetcher: () => createPlaywrightFetcher({ userAgent: CRAWLER_USER_AGENT }),
    httpGet: createHttpTextClient({ userAgent: CRAWLER_USER_AGENT }),
    userAgentToken: CRAWLER_USER_AGENT_TOKEN,
    limits: { maxPages: 50, maxDepth: 3, minDelayMs: 0, maxDelayMs: 0 },
    sleep: async () => {},
  };
}

/** Requests a crawl and runs it right away, as the worker would. */
async function crawlNow(sourceId: string, deps = crawlDeps()) {
  const jobs: string[] = [];
  const { crawlRunId } = await requestCrawl(
    { db, queue: { enqueueCrawl: async ({ crawlRunId: id }) => void jobs.push(id) } },
    sourceId,
  );
  expect(jobs).toEqual([crawlRunId]);
  const result = await runCrawl(deps, crawlRunId, { isLastAttempt: true });
  const [run] = await db.select().from(crawlRuns).where(eq(crawlRuns.id, crawlRunId));
  return { result, run, crawlRunId };
}

async function pagesOf(sourceId: string) {
  return db
    .select({ url: documents.url, deletedAt: documents.deletedAt })
    .from(documents)
    .where(eq(documents.sourceId, sourceId))
    .orderBy(documents.url);
}

describe("job di crawl", () => {
  test("primo crawl: pagine salvate, una versione ciascuna, una notifica per l'ingestion", async () => {
    const sourceId = await newSource();
    const events: DocumentVersionFetched[] = [];
    const { run } = await crawlNow(sourceId, crawlDeps(events));

    expect(run?.status).toBe("completed");
    expect(run?.pagesFound).toBe(4);
    expect(run?.pagesChanged).toBe(4);
    const [source] = await db.select().from(sources).where(eq(sources.id, sourceId));
    expect((await pagesOf(sourceId)).map((p) => p.url)).toEqual(
      [source?.rootUrl ?? "", `${base}/eventi`, `${base}/menu`, `${base}/menu/pesce`].sort(),
    );
    expect(events).toHaveLength(4);
    expect(source?.lastCrawledAt).not.toBeNull();
  }, 60_000);

  test("secondo crawl: solo le pagine cambiate diventano versioni nuove, quella sparita si nasconde", async () => {
    const sourceId = await newSource();
    await crawlNow(sourceId);

    site.menu = "Carbonara 13 €";
    site.hasEvents = false;
    const events: DocumentVersionFetched[] = [];
    const { run } = await crawlNow(sourceId, crawlDeps(events));

    expect(run?.pagesFound).toBe(3);
    // The menu and the home page, which lost its "Eventi" link; /eventi is gone.
    expect(run?.pagesChanged).toBe(2);
    expect(run?.pagesRemoved).toBe(1);
    expect(events).toHaveLength(2);
    const pages = await pagesOf(sourceId);
    expect(pages.find((p) => p.url === `${base}/eventi`)?.deletedAt).not.toBeNull();
    expect(pages.find((p) => p.url === `${base}/menu`)?.deletedAt).toBeNull();
  }, 60_000);

  test("un errore temporaneo su una pagina non nasconde quelle raggiungibili solo da lì", async () => {
    const sourceId = await newSource();
    await crawlNow(sourceId);

    site.menuStatus = 503;
    const temporary = await crawlNow(sourceId);
    expect(temporary.run?.status).toBe("completed");
    expect(temporary.run?.pagesRemoved).toBe(0);
    expect((await pagesOf(sourceId)).every((p) => p.deletedAt === null)).toBe(true);

    // A 404 instead is an answer: the page and those linked only from it are gone.
    site.menuStatus = 404;
    const gone = await crawlNow(sourceId);
    expect(gone.run?.pagesRemoved).toBe(2);
  }, 60_000);

  test("un crawl già concluso non si riesegue (job doppione)", async () => {
    const sourceId = await newSource();
    const { crawlRunId } = await crawlNow(sourceId);
    const again = await runCrawl(crawlDeps(), crawlRunId, { isLastAttempt: true });
    expect(again).toEqual({ outcome: "skipped", reason: "crawl già completed" });
  }, 60_000);

  test("una seconda richiesta mentre il crawl è in coda restituisce lo stesso crawl", async () => {
    const sourceId = await newSource();
    const queue = { enqueueCrawl: async () => {} };
    const first = await requestCrawl({ db, queue }, sourceId);
    const second = await requestCrawl({ db, queue }, sourceId);
    expect(second).toEqual({ crawlRunId: first.crawlRunId, created: false });
  });

  test("robots.txt in errore: crawl fallito, nessuna pagina toccata", async () => {
    const sourceId = await newSource();
    site.robotsStatus = 503;
    const { run, result } = await crawlNow(sourceId);
    expect(result.outcome).toBe("failed");
    expect(run?.status).toBe("failed");
    expect(run?.error).toContain("robots.txt");
    expect(await pagesOf(sourceId)).toEqual([]);
  }, 60_000);

  test("errore durante il crawl: torna in coda, o fallisce all'ultimo tentativo", async () => {
    const sourceId = await newSource();
    const broken: RunCrawlDeps = {
      ...crawlDeps(),
      documents: {
        db,
        notifier: noopVersionNotifier,
        storage: {
          ...storage,
          put: async () => {
            throw new Error("storage non raggiungibile");
          },
        },
      },
    };
    const { crawlRunId } = await requestCrawl(
      { db, queue: { enqueueCrawl: async () => {} } },
      sourceId,
    );
    const status = async () =>
      (await db.select().from(crawlRuns).where(eq(crawlRuns.id, crawlRunId)))[0];

    await expect(runCrawl(broken, crawlRunId, { isLastAttempt: false })).rejects.toThrow(/storage/);
    expect((await status())?.status).toBe("queued");

    await expect(runCrawl(broken, crawlRunId, { isLastAttempt: true })).rejects.toThrow(/storage/);
    expect((await status())?.status).toBe("failed");
    expect((await status())?.error).toContain("storage non raggiungibile");
  }, 60_000);
});
