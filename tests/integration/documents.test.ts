/**
 * Integration test of the documents module on local Postgres (through the pooler) and Supabase
 * Storage.
 * Requires the local stack (`bun run infra:up`) and the variables in .env.
 * Each test creates its own site and deletes it at the end (cascading to pages and versions, plus
 * the files).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, gt, inArray } from "drizzle-orm";
import { runMaintenance } from "../../src/apps/worker/maintenance-worker";
import {
  activateVersion,
  type DocumentsDeps,
  type DocumentVersionFetched,
  markFailed,
  markGonePages,
  markMissingPages,
  markReady,
  pruneOldVersions,
  type RegisterVersionInput,
  registerVersion,
  startProcessing,
} from "../../src/modules/documents";
import { documents, documentVersions } from "../../src/modules/documents/infra/schema";
import { sources } from "../../src/modules/sources/infra/schema";
import { loadEnv } from "../../src/platform/config/env";
import { createDatabase } from "../../src/platform/db/client";
import { createLogger } from "../../src/platform/observability/logger";
import {
  createSupabaseFileStorage,
  type FileStorage,
  loadStorageEnv,
} from "../../src/platform/storage/file-storage";

const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: 4 });
const db = database.db;
let storage: FileStorage;
const createdSources: string[] = [];

beforeAll(async () => {
  storage = await createSupabaseFileStorage(loadStorageEnv());
});

afterEach(async () => {
  if (createdSources.length === 0) return;
  const keys = await db
    .select({ key: documentVersions.storageKey })
    .from(documentVersions)
    .where(inArray(documentVersions.sourceId, createdSources));
  await storage.remove(keys.map((k) => k.key));
  await db.delete(sources).where(inArray(sources.id, createdSources));
  createdSources.length = 0;
});

afterAll(() => database.close());

/** Dependencies with a notifier that records the events it receives. */
function deps(overrides: Partial<DocumentsDeps> = {}) {
  const events: DocumentVersionFetched[] = [];
  const warnings: string[] = [];
  return {
    events,
    warnings,
    deps: {
      db,
      storage,
      notifier: {
        async versionFetched(event: DocumentVersionFetched) {
          events.push(event);
        },
      },
      onWarning: (message: string) => warnings.push(message),
      ...overrides,
    } satisfies DocumentsDeps,
  };
}

async function newSource(): Promise<string> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const [source] = await db
    .insert(sources)
    .values({ restaurantName: `Test ${suffix}`, rootUrl: `https://${suffix}.test` })
    .returning({ id: sources.id });
  if (!source) throw new Error("sito non creato");
  createdSources.push(source.id);
  return source.id;
}

function page(sourceId: string, content: string, path = "/menu"): RegisterVersionInput {
  return {
    sourceId,
    crawlRunId: null,
    url: `https://x.test${path}`,
    title: "Menu",
    kind: "html",
    contentType: "text/html; charset=utf-8",
    httpStatus: 200,
    contentHash: `hash-${content}`,
    body: new TextEncoder().encode(`<p>${content}</p>`),
    fetchedAt: new Date(),
  };
}

async function versionsOf(documentId: string) {
  return db
    .select()
    .from(documentVersions)
    .where(eq(documentVersions.documentId, documentId))
    .orderBy(documentVersions.versionNumber);
}

describe("registerVersion", () => {
  test("pagina nuova: file nello storage, versione fetched, una notifica", async () => {
    const sourceId = await newSource();
    const { deps: d, events } = deps();

    const result = await registerVersion(d, page(sourceId, "carbonara"));

    expect(result.outcome).toBe("created");
    if (result.outcome !== "created") return;
    expect(result.versionNumber).toBe(1);
    const [version] = await versionsOf(result.documentId);
    expect(version?.status).toBe("fetched");
    const file = new TextDecoder().decode(await storage.get(version?.storageKey ?? ""));
    expect(file).toBe("<p>carbonara</p>");
    expect(events).toEqual([
      { versionId: result.versionId, documentId: result.documentId, sourceId },
    ]);
  });

  test("contenuto uguale: nessuna versione nuova e nessuna notifica", async () => {
    const sourceId = await newSource();
    const { deps: d, events } = deps();
    const first = await registerVersion(d, page(sourceId, "carbonara"));
    const second = await registerVersion(d, page(sourceId, "carbonara"));

    expect(second).toEqual({ outcome: "unchanged", documentId: first.documentId });
    expect(await versionsOf(first.documentId)).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  test("contenuto cambiato: versione 2", async () => {
    const sourceId = await newSource();
    const { deps: d } = deps();
    await registerVersion(d, page(sourceId, "carbonara"));
    const second = await registerVersion(d, page(sourceId, "amatriciana"));
    expect(second.outcome === "created" && second.versionNumber).toBe(2);
  });

  test("ultima versione fallita con lo stesso contenuto: si crea una versione nuova", async () => {
    const sourceId = await newSource();
    const { deps: d } = deps();
    const first = await registerVersion(d, page(sourceId, "carbonara"));
    if (first.outcome !== "created") throw new Error("attesa versione creata");
    await markFailed(db, first.versionId, "servizio di embedding non raggiungibile");

    const retry = await registerVersion(d, page(sourceId, "carbonara"));
    expect(retry.outcome === "created" && retry.versionNumber).toBe(2);
  });

  test("una notifica fallita non annulla la versione: resta fetched per la riconciliazione", async () => {
    const sourceId = await newSource();
    const { deps: d, warnings } = deps({
      notifier: {
        async versionFetched() {
          throw new Error("Redis non raggiungibile");
        },
      },
    });
    const result = await registerVersion(d, page(sourceId, "carbonara"));
    expect(result.outcome).toBe("created");
    expect(warnings).toEqual(["notifica della nuova versione fallita"]);
    expect((await versionsOf(result.documentId))[0]?.status).toBe("fetched");
  });

  test("due registrazioni parallele dello stesso contenuto creano una sola versione", async () => {
    const sourceId = await newSource();
    const { deps: d, events } = deps();
    const results = await Promise.all([
      registerVersion(d, page(sourceId, "carbonara")),
      registerVersion(d, page(sourceId, "carbonara")),
    ]);
    const documentId = results[0]?.documentId ?? "";
    expect(results.map((r) => r.outcome).sort()).toEqual(["created", "unchanged"]);
    expect(await versionsOf(documentId)).toHaveLength(1);
    expect(events).toHaveLength(1);
  });
});

describe("pagine sparite", () => {
  test("le pagine non viste si nascondono e tornano se ricompaiono", async () => {
    const sourceId = await newSource();
    const { deps: d } = deps();
    const menu = await registerVersion(d, page(sourceId, "carbonara", "/menu"));
    await registerVersion(d, page(sourceId, "orari", "/orari"));

    const removed = await markMissingPages(db, { sourceId, seenUrls: ["https://x.test/orari"] });
    expect(removed).toBe(1);
    const deletedAt = async () =>
      (await db.select().from(documents).where(eq(documents.id, menu.documentId)))[0]?.deletedAt;
    expect(await deletedAt()).not.toBeNull();

    await registerVersion(d, page(sourceId, "carbonara", "/menu"));
    expect(await deletedAt()).toBeNull();
  });

  test("un crawl senza pagine non cancella il sito", async () => {
    const sourceId = await newSource();
    const { deps: d } = deps();
    await registerVersion(d, page(sourceId, "carbonara"));
    expect(await markMissingPages(db, { sourceId, seenUrls: [] })).toBe(0);
  });

  test("markGonePages nasconde solo le pagine indicate, e nessuna se l'elenco è vuoto", async () => {
    const sourceId = await newSource();
    const { deps: d } = deps();
    await registerVersion(d, page(sourceId, "carbonara", "/menu"));
    await registerVersion(d, page(sourceId, "orari", "/orari"));
    expect(await markGonePages(db, { sourceId, goneUrls: [] })).toBe(0);
    expect(await markGonePages(db, { sourceId, goneUrls: ["https://x.test/menu"] })).toBe(1);
    const visible = await db
      .select({ url: documents.url, deletedAt: documents.deletedAt })
      .from(documents)
      .where(eq(documents.sourceId, sourceId));
    expect(visible.filter((p) => p.deletedAt === null).map((p) => p.url)).toEqual([
      "https://x.test/orari",
    ]);
  });
});

describe("ciclo di vita delle versioni", () => {
  test("fetched → processing → ready → active, e la vecchia diventa superseded", async () => {
    const sourceId = await newSource();
    const { deps: d } = deps();
    const v1 = await registerVersion(d, page(sourceId, "carbonara"));
    const v2 = await registerVersion(d, page(sourceId, "amatriciana"));
    if (v1.outcome !== "created" || v2.outcome !== "created")
      throw new Error("attese due versioni");

    for (const v of [v1, v2]) {
      expect(await startProcessing(db, v.versionId)).toBe(true);
      expect(await startProcessing(db, v.versionId)).toBe(true); // resumed job: that's fine
      await markReady(db, v.versionId);
      await activateVersion(db, v.versionId);
    }

    const statuses = (await versionsOf(v1.documentId)).map((v) => v.status);
    expect(statuses).toEqual(["superseded", "active"]);
    const [doc] = await db.select().from(documents).where(eq(documents.id, v1.documentId));
    expect(doc?.activeVersionId).toBe(v2.versionId);
    // A duplicate job on an already active version redoes nothing.
    expect(await startProcessing(db, v2.versionId)).toBe(false);
  });

  test("una versione vecchia che finisce tardi non sostituisce quella nuova", async () => {
    const sourceId = await newSource();
    const { deps: d } = deps();
    const v1 = await registerVersion(d, page(sourceId, "carbonara"));
    const v2 = await registerVersion(d, page(sourceId, "amatriciana"));
    if (v1.outcome !== "created" || v2.outcome !== "created")
      throw new Error("attese due versioni");
    for (const v of [v1, v2]) {
      await startProcessing(db, v.versionId);
      await markReady(db, v.versionId);
    }

    expect(await activateVersion(db, v2.versionId)).toBe("active");
    expect(await activateVersion(db, v1.versionId)).toBe("superseded");

    expect((await versionsOf(v1.documentId)).map((v) => v.status)).toEqual([
      "superseded",
      "active",
    ]);
    const [doc] = await db.select().from(documents).where(eq(documents.id, v1.documentId));
    expect(doc?.activeVersionId).toBe(v2.versionId);
  });

  test("non si attiva una versione che non è ready", async () => {
    const sourceId = await newSource();
    const { deps: d } = deps();
    const v1 = await registerVersion(d, page(sourceId, "carbonara"));
    if (v1.outcome !== "created") throw new Error("attesa versione creata");
    await expect(activateVersion(db, v1.versionId)).rejects.toThrow(/ready/);
  });
});

describe("pulizia delle versioni vecchie", () => {
  test("tiene le ultime N, mai quella attiva, e cancella anche i file", async () => {
    const sourceId = await newSource();
    const { deps: d } = deps();
    const created = [];
    for (let i = 1; i <= 6; i++) {
      const v = await registerVersion(d, page(sourceId, `menu-${i}`));
      if (v.outcome !== "created") throw new Error("attesa versione creata");
      created.push(v);
    }
    const ids = created.map((v) => v.versionId);
    const documentId = created[0]?.documentId ?? "";
    // v1 is the active one (the RAG is using it), v2-v6 are finished.
    await db
      .update(documentVersions)
      .set({ status: "superseded" })
      .where(inArray(documentVersions.id, ids.slice(1)));
    await db
      .update(documentVersions)
      .set({ status: "active" })
      .where(eq(documentVersions.id, ids[0] ?? ""));
    await db.update(documents).set({ activeVersionId: ids[0] }).where(eq(documents.id, documentId));
    const v2Key = (await versionsOf(documentId))[1]?.storageKey ?? "";

    // Only this test's site: the other pages in the local database keep their versions.
    const deleted = await pruneOldVersions(d, { keep: 3, sourceId });

    // The 3 most recent stay (v4, v5, v6), plus v1, which is active even though it is old.
    expect(deleted).toBe(2);
    expect((await versionsOf(documentId)).map((v) => v.versionNumber)).toEqual([1, 4, 5, 6]);
    await expect(storage.get(v2Key)).rejects.toThrow();
  });

  test("il giro giornaliero tiene le ultime 10 versioni", async () => {
    const sourceId = await newSource();
    const { deps: d } = deps();
    let documentId = "";
    for (let i = 1; i <= 12; i++) {
      const v = await registerVersion(d, page(sourceId, `menu-${i}`));
      if (v.outcome !== "created") throw new Error("attesa versione creata");
      documentId = v.documentId;
    }
    // v1 is still waiting to be processed: it stays, even though it is the oldest.
    await db
      .update(documentVersions)
      .set({ status: "superseded" })
      .where(
        and(eq(documentVersions.documentId, documentId), gt(documentVersions.versionNumber, 1)),
      );

    const result = await runMaintenance("prune", {
      db,
      storage,
      logger: createLogger({ name: "test", level: "silent" }),
      crawlQueue: { enqueueCrawl: async () => {} },
      versionNotifier: d.notifier,
      locations: { recover: async () => false },
    });

    expect(result).toEqual({ versionsDeleted: expect.any(Number) });
    expect((await versionsOf(documentId)).map((v) => v.versionNumber)).toEqual([
      1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
  });
});
