/** POST /sources on the real local database, with a fake queue that records the jobs. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { crawlRuns, sources } from "@modules/sources/infra/schema";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { eq, inArray } from "drizzle-orm";
import pino from "pino";
import { buildApi } from "../../src/apps/api/app";

const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: 4 });
const db = database.db;
const adminToken = "token-admin-di-prova-lungo-almeno-32-caratteri";
const enqueued: string[] = [];

const app = buildApi({
  logger: pino({ level: "silent" }),
  readinessChecks: {},
  adminToken,
  sources: {
    db,
    queue: { enqueueCrawl: async ({ crawlRunId }) => void enqueued.push(crawlRunId) },
  },
});

/** Each test uses its own domain, so it doesn't clash with the development data. */
const domain = () => `test-${crypto.randomUUID().slice(0, 8)}.example`;
const created: string[] = [];

afterEach(async () => {
  enqueued.length = 0;
  if (created.length) await db.delete(sources).where(inArray(sources.id, created));
  created.length = 0;
});

afterAll(async () => {
  await app.close();
  await database.close();
});

async function post(body: unknown, token: string | null = adminToken) {
  const response = await app.inject({
    method: "POST",
    url: "/sources",
    payload: body as object,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const json = response.json();
  if (json?.sourceId) created.push(json.sourceId);
  return { status: response.statusCode, json };
}

describe("POST /sources", () => {
  test("senza token o con token sbagliato risponde 401", async () => {
    const body = { restaurantName: "Da Mario", rootUrl: `https://${domain()}` };
    expect((await post(body, null)).status).toBe(401);
    expect((await post(body, "sbagliato")).status).toBe(401);
  });

  test("crea il sito, un crawl in coda, e risponde 202 senza aspettare il crawl", async () => {
    const host = domain();
    const { status, json } = await post({
      restaurantName: "Da Mario",
      rootUrl: `https://www.${host}/?utm_source=x`,
      excludePatterns: ["^/eventi/"],
    });
    expect(status).toBe(202);
    expect(enqueued).toEqual([json.crawlRunId]);

    const [source] = await db.select().from(sources).where(eq(sources.id, json.sourceId));
    expect(source?.rootUrl).toBe(`https://www.${host}/`);
    expect(source?.siteKey).toBe(host);
    expect(source?.excludePatterns).toEqual(["^/eventi/"]);
    expect(source?.crawlIntervalHours).toBe(168);
    const [run] = await db.select().from(crawlRuns).where(eq(crawlRuns.id, json.crawlRunId));
    expect(run?.status).toBe("queued");
    expect(run?.sourceId).toBe(json.sourceId);
  });

  test("un dominio senza schema si intende in https", async () => {
    const host = domain();
    const { status, json } = await post({ restaurantName: "Da Mario", rootUrl: host });
    expect(status).toBe(202);
    const [source] = await db.select().from(sources).where(eq(sources.id, json.sourceId));
    expect(source?.rootUrl).toBe(`https://${host}/`);
  });

  test("lo stesso sito scritto diversamente risponde 409 con l'id esistente, senza nuovi crawl", async () => {
    const host = domain();
    const first = await post({ restaurantName: "Da Mario", rootUrl: `https://www.${host}` });
    enqueued.length = 0;
    const again = await post({ restaurantName: "Mario", rootUrl: `http://${host}/menu` });
    expect(again.status).toBe(409);
    expect(again.json).toMatchObject({ error: "source_exists", sourceId: first.json.sourceId });
    expect(enqueued).toEqual([]);
    const runs = await db
      .select()
      .from(crawlRuns)
      .where(eq(crawlRuns.sourceId, first.json.sourceId));
    expect(runs).toHaveLength(1);
  });

  test("due richieste simultanee per lo stesso sito: una 202 e una 409", async () => {
    const rootUrl = `https://${domain()}`;
    const results = await Promise.all([
      post({ restaurantName: "A", rootUrl }),
      post({ restaurantName: "B", rootUrl }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
  });

  test("dati non validi rispondono 400 e non salvano nulla", async () => {
    const host = domain();
    const cases = [
      { restaurantName: "", rootUrl: `https://${host}` },
      { restaurantName: "Da Mario", rootUrl: `ftp://${host}` },
      { restaurantName: "Da Mario", rootUrl: "non un url" },
      { restaurantName: "Da Mario", rootUrl: "http://localhost:3000" },
      { restaurantName: "Da Mario", rootUrl: "192.168.1.1" },
      { restaurantName: "Da Mario", rootUrl: "http://[::1]/" },
      { restaurantName: "Da Mario", rootUrl: `https://${host}`, excludePatterns: ["(aperta"] },
      { restaurantName: "Da Mario", rootUrl: `https://${host}`, crawlIntervalHours: 0 },
    ];
    for (const body of cases) {
      const { status, json } = await post(body);
      expect({ body, status }).toEqual({ body, status: 400 });
      expect(json.error).toBe("invalid_request");
    }
    expect(await db.select().from(sources).where(eq(sources.siteKey, host))).toEqual([]);
  });
});
