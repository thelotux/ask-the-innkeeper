/**
 * Ingestion job (cleaning, chunks, embeddings, activation) on local Postgres and Storage.
 * The embeddings are fake (no calls to OpenRouter) but use the default configured model: if the
 * test creates an active index, it is the one the worker would use.
 * Each test creates its own site and deletes only what it created.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  cleanTextKeyOf,
  hasPendingVersions,
  listActiveVersions,
  noopVersionNotifier,
  registerVersion,
  renotifyStaleVersions,
} from "@modules/documents";
import { documents, documentVersions } from "@modules/documents/infra/schema";
import { ingestVersion, reindexVersion } from "@modules/ingestion";
import { chunkEmbeddings, chunks } from "@modules/ingestion/infra/schema";
import { sources } from "@modules/sources/infra/schema";
import type { EmbeddingProvider } from "@platform/ai/embeddings";
import type { PdfReader, PdfReadRequest } from "@platform/ai/pdf-reader";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import {
  createSupabaseFileStorage,
  type FileStorage,
  loadStorageEnv,
} from "@platform/storage/file-storage";
import { eq, inArray, sql } from "drizzle-orm";

const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: 4 });
const db = database.db;
let storage: FileStorage;
const createdSources: string[] = [];

beforeAll(async () => {
  storage = await createSupabaseFileStorage(loadStorageEnv());
});

afterEach(async () => {
  if (createdSources.length === 0) return;
  const rows = await db
    .select({ key: documentVersions.storageKey })
    .from(documentVersions)
    .where(inArray(documentVersions.sourceId, createdSources));
  await storage.remove(rows.flatMap((r) => [r.key, cleanTextKeyOf(r.key)]));
  await db.delete(sources).where(inArray(sources.id, createdSources));
  createdSources.length = 0;
});

afterAll(async () => {
  await database.close();
});

/** Fake but valid vectors: 1536 numbers that depend on the text. */
function fakeEmbedder(calls: string[][] = []): EmbeddingProvider {
  const vectorOf = (text: string) =>
    Array.from({ length: 1536 }, (_, i) => Math.sin(text.length + i));
  return {
    provider: "openrouter",
    model: "openai/text-embedding-3-small",
    dimension: 1536,
    embedDocuments: async (texts) => {
      calls.push([...texts]);
      return texts.map(vectorOf);
    },
    embedQuery: async (text) => vectorOf(text),
  };
}

/** A fake PDF reader: returns the given Markdown and records the requests. */
function fakePdfReader(markdown: string, requests: PdfReadRequest[] = []): PdfReader {
  return {
    model: "lettore-finto",
    read: async (request) => {
      requests.push(request);
      return { text: markdown };
    },
  };
}

const unusedPdfReader: PdfReader = {
  model: "lettore-finto",
  read: async () => {
    throw new Error("nessun PDF in questo test");
  },
};

const deps = () => ({ db, storage, embedder: fakeEmbedder(), pdfReader: unusedPdfReader });

async function chunksOf(versionId: string) {
  return db.select().from(chunks).where(eq(chunks.versionId, versionId)).orderBy(chunks.ordinal);
}

const host = () => `https://test-${crypto.randomUUID().slice(0, 8)}.example`;

/** A site with one downloaded page, as the crawler leaves it: a `fetched` version. */
async function fetchedPage(html: string, path = "/menu") {
  const root = host();
  const [source] = await db
    .insert(sources)
    .values({ restaurantName: "Prova", rootUrl: `${root}/` })
    .returning({ id: sources.id });
  if (!source) throw new Error("sito non creato");
  createdSources.push(source.id);
  const saved = await registerVersion(
    { db, storage, notifier: noopVersionNotifier },
    {
      sourceId: source.id,
      crawlRunId: null,
      url: `${root}${path}`,
      title: "Menu",
      kind: "html",
      contentType: "text/html; charset=utf-8",
      httpStatus: 200,
      contentHash: crypto.randomUUID(),
      body: new TextEncoder().encode(html),
      fetchedAt: new Date(),
    },
  );
  if (saved.outcome !== "created") throw new Error("versione non creata");
  return saved.versionId;
}

/** A new version of the same page, with different content. */
async function newVersionOf(versionId: string, html: string) {
  const [page] = await db
    .select({ sourceId: documentVersions.sourceId, documentId: documentVersions.documentId })
    .from(documentVersions)
    .where(eq(documentVersions.id, versionId));
  const [doc] = await db
    .select({ url: documents.url })
    .from(documents)
    .where(eq(documents.id, page?.documentId ?? ""));
  const saved = await registerVersion(
    { db, storage, notifier: noopVersionNotifier },
    {
      sourceId: page?.sourceId ?? "",
      crawlRunId: null,
      url: doc?.url ?? "",
      title: "Menu",
      kind: "html",
      contentType: "text/html; charset=utf-8",
      httpStatus: 200,
      contentHash: crypto.randomUUID(),
      body: new TextEncoder().encode(html),
      fetchedAt: new Date(),
    },
  );
  if (saved.outcome !== "created") throw new Error("versione non creata");
  return saved.versionId;
}

async function versionOf(versionId: string) {
  const [row] = await db.select().from(documentVersions).where(eq(documentVersions.id, versionId));
  return row;
}

async function cleanTextOf(versionId: string) {
  const version = await versionOf(versionId);
  return new TextDecoder().decode(await storage.get(cleanTextKeyOf(version?.storageKey ?? "")));
}

const MENU =
  "<html><body><nav>Home Menu</nav><main><h1>Menu</h1><p>Carbonara 12 €</p></main><footer>Tel. 0871 000000</footer></body></html>";

/** A site with a downloaded PDF. The body is not a real PDF: the reader is fake. */
async function fetchedPdf(path = "/wp-content/uploads/2025/03/Carta%20menu.pdf") {
  const root = host();
  const [source] = await db
    .insert(sources)
    .values({ restaurantName: "Prova", rootUrl: `${root}/` })
    .returning({ id: sources.id });
  if (!source) throw new Error("sito non creato");
  createdSources.push(source.id);
  const saved = await registerVersion(
    { db, storage, notifier: noopVersionNotifier },
    {
      sourceId: source.id,
      crawlRunId: null,
      url: `${root}${path}`,
      title: null,
      kind: "pdf",
      contentType: "application/pdf",
      httpStatus: 200,
      contentHash: crypto.randomUUID(),
      body: new TextEncoder().encode("%PDF-1.4 finto"),
      fetchedAt: new Date(),
    },
  );
  if (saved.outcome !== "created") throw new Error("versione non creata");
  return saved.versionId;
}

describe("ingestion dei PDF", () => {
  test("ogni PDF si trascrive con il modello: sezioni e piatti diventano chunk", async () => {
    const versionId = await fetchedPdf();
    const requests: PdfReadRequest[] = [];
    const reader = fakePdfReader(
      "```markdown\n# Menu\n\n## Il buon inizio (antipasti)\n\n- **Pallotte cac e ov** — 7,00 € — Palline di pane e formaggio in salsa di pomodoro, preparate ogni mattina in cucina con la ricetta di casa.\n- **Scamorza al forno** — 11,00 € — Servita con miele di acacia, noci tostate e fette di pane casereccio.\n\n## I dolci\n\n- **Tiramisù** — 6,00 € — Con mascarpone fresco e cacao amaro, servito in bicchiere.\n```",
      requests,
    );
    const result = await ingestVersion({ ...deps(), pdfReader: reader }, versionId, {
      isLastAttempt: false,
    });

    expect(result.outcome).toBe("active");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.filename).toBe("Carta menu.pdf");
    expect(new TextDecoder().decode(requests[0]?.pdf)).toBe("%PDF-1.4 finto");
    // The ```markdown block is removed; the clean Markdown is saved next to the PDF.
    expect(await cleanTextOf(versionId)).toStartWith("# Menu\n\n## Il buon inizio (antipasti)");
    const saved = await chunksOf(versionId);
    // The desserts section is short: it is merged into the previous one and keeps its heading.
    expect(saved.map((c) => c.heading)).toEqual(["Menu › Il buon inizio (antipasti)"]);
    expect(saved[0]?.content).toContain("**I dolci**");
    expect(saved[0]?.content).toContain("**Pallotte cac e ov** — 7,00 €");
    expect(saved[0]?.contextHeader).toBe("Prova · Menu › Il buon inizio (antipasti)");
  });

  test("un nome di file con un % non valido resta com'è e il PDF si legge", async () => {
    const versionId = await fetchedPdf("/menu-sconto-50%.pdf");
    const requests: PdfReadRequest[] = [];
    const pdfReader = fakePdfReader("# Menu\n\nCarbonara 12 €", requests);
    const result = await ingestVersion({ ...deps(), pdfReader }, versionId, {
      isLastAttempt: false,
    });
    expect(result.outcome).toBe("active");
    expect(requests[0]?.filename).toBe("menu-sconto-50%.pdf");
  });

  test("se il modello fallisce non si ripiega sul testo grezzo: all'ultimo tentativo la versione fallisce", async () => {
    const versionId = await fetchedPdf();
    const failing: PdfReader = {
      model: "lettore-finto",
      read: async () => {
        throw new Error("HTTP 502");
      },
    };
    await expect(
      ingestVersion({ ...deps(), pdfReader: failing }, versionId, { isLastAttempt: true }),
    ).rejects.toThrow("HTTP 502");
    expect(await versionOf(versionId)).toMatchObject({ status: "failed" });
    expect(await chunksOf(versionId)).toEqual([]);
  });
});

describe("ingestion di una versione", () => {
  test("una pagina con solo un titolo (es. un modulo) fallisce con un motivo chiaro", async () => {
    const versionId = await fetchedPage(
      "<main><h2>Iscriviti alla newsletter</h2><form><input name=email></form></main>",
      "/newsletter",
    );
    const result = await ingestVersion(deps(), versionId, { isLastAttempt: false });
    expect(result).toMatchObject({
      outcome: "failed",
      reason: expect.stringContaining("solo titoli"),
    });
    expect(await chunksOf(versionId)).toEqual([]);
  });

  test("pulisce la pagina, salva chunk e vettori e attiva la versione", async () => {
    const versionId = await fetchedPage(MENU);
    const calls: string[][] = [];
    const result = await ingestVersion({ ...deps(), embedder: fakeEmbedder(calls) }, versionId, {
      isLastAttempt: false,
    });

    expect(result).toMatchObject({ outcome: "active", chunks: 1 });
    expect((await versionOf(versionId))?.status).toBe("active");
    expect(await cleanTextOf(versionId)).toBe("# Menu\n\nCarbonara 12 €");

    const saved = await chunksOf(versionId);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      ordinal: 0,
      heading: "Menu",
      // The h1 repeats the page title: it appears only once in the header.
      contextHeader: "Prova · Menu",
      content: "Carbonara 12 €",
    });
    // The model gets the context header followed by the content.
    expect(calls).toEqual([["Prova · Menu\n\nCarbonara 12 €"]]);

    const vectors = await db
      .select()
      .from(chunkEmbeddings)
      .where(eq(chunkEmbeddings.chunkId, saved[0]?.id ?? ""));
    expect(vectors).toHaveLength(1);
    expect(vectors[0]?.embedding).toHaveLength(1536);
  });

  test('la ricerca testuale in italiano trova il chunk (le parole vuote come "la" si ignorano)', async () => {
    const versionId = await fetchedPage(MENU);
    await ingestVersion(deps(), versionId, { isLastAttempt: false });
    const [found] = await db
      .select({ id: chunks.id })
      .from(chunks)
      .where(
        sql`${chunks.versionId} = ${versionId} and ${chunks.searchText} @@ plainto_tsquery('italian', 'la carbonara')`,
      );
    expect(found).toBeDefined();
  });

  test("la nuova versione di una pagina sostituisce la precedente", async () => {
    const first = await fetchedPage(MENU);
    await ingestVersion(deps(), first, { isLastAttempt: false });
    const second = await newVersionOf(first, MENU.replace("12 €", "13 €"));
    await ingestVersion(deps(), second, { isLastAttempt: false });

    expect((await versionOf(first))?.status).toBe("superseded");
    expect((await versionOf(second))?.status).toBe("active");
    expect((await chunksOf(second))[0]?.content).toBe("Carbonara 13 €");
  });

  test("se gli embedding falliscono non resta nessun chunk e il job si ritenta", async () => {
    const versionId = await fetchedPage(MENU);
    const failing: EmbeddingProvider = {
      ...fakeEmbedder(),
      embedDocuments: async () => {
        throw new Error("OpenRouter non raggiungibile");
      },
    };
    await expect(
      ingestVersion({ ...deps(), embedder: failing }, versionId, { isLastAttempt: false }),
    ).rejects.toThrow("OpenRouter");
    expect((await versionOf(versionId))?.status).toBe("processing");
    expect(await chunksOf(versionId)).toHaveLength(0);
  });

  test("reindex rifà testo e chunk di una versione attiva, dal file salvato", async () => {
    const versionId = await fetchedPage(MENU);
    await ingestVersion(deps(), versionId, { isLastAttempt: false });
    // As if the page had been processed with old rules.
    await db.update(chunks).set({ content: "Vecchio" }).where(eq(chunks.versionId, versionId));
    const calls: string[][] = [];
    const reindex = (options?: { dryRun: boolean }) =>
      reindexVersion({ ...deps(), embedder: fakeEmbedder(calls) }, versionId, options);

    const change = { outcome: "changed", added: ["Carbonara 12 €"], removed: ["Vecchio"] };
    expect(await reindex({ dryRun: true })).toMatchObject(change);
    expect((await chunksOf(versionId))[0]?.content).toBe("Vecchio");
    expect(calls).toHaveLength(0);

    expect(await reindex()).toMatchObject(change);
    const [chunk] = await chunksOf(versionId);
    expect(chunk?.content).toBe("Carbonara 12 €");
    expect(await db.$count(chunkEmbeddings, eq(chunkEmbeddings.chunkId, chunk?.id ?? ""))).toBe(1);
    const version = await versionOf(versionId);
    expect(version?.status).toBe("active");
    expect(await listActiveVersions(db, version?.sourceId ?? "")).toMatchObject([{ versionId }]);

    // Nothing new: no calls for embeddings.
    expect(await reindex()).toEqual({ outcome: "unchanged" });
    expect(calls).toHaveLength(1);
  });

  test("reindex di un PDF riusa la trascrizione salvata", async () => {
    const versionId = await fetchedPdf();
    const pdfReader = fakePdfReader("# Menu\n\nCarbonara 12 €");
    await ingestVersion({ ...deps(), pdfReader }, versionId, { isLastAttempt: false });
    await db.update(chunks).set({ content: "Vecchio" }).where(eq(chunks.versionId, versionId));
    // `deps()` has a PDF reader that fails if called.
    expect((await reindexVersion(deps(), versionId)).outcome).toBe("changed");
    expect((await chunksOf(versionId))[0]?.content).toBe("Carbonara 12 €");
  });

  test("il footer resta nella homepage", async () => {
    const versionId = await fetchedPage(MENU, "/");
    await ingestVersion(deps(), versionId, { isLastAttempt: false });
    expect(await cleanTextOf(versionId)).toContain("Tel. 0871 000000");
  });

  test("una versione già elaborata non si rielabora (job doppione)", async () => {
    const versionId = await fetchedPage(MENU);
    await ingestVersion(deps(), versionId, { isLastAttempt: false });
    const again = await ingestVersion(deps(), versionId, { isLastAttempt: false });
    expect(again.outcome).toBe("skipped");
  });

  test("una versione ferma in ready si rinotifica e il job la attiva senza rielaborarla", async () => {
    const versionId = await fetchedPage(MENU);
    // As if the worker had stopped between `markReady` and `activateVersion`.
    await db
      .update(documentVersions)
      .set({ status: "ready", createdAt: sql`now() - make_interval(mins => 40)` })
      .where(eq(documentVersions.id, versionId));
    const sourceId = (await versionOf(versionId))?.sourceId ?? "";
    expect(await hasPendingVersions(db, sourceId)).toBe(true);

    const events: string[] = [];
    await renotifyStaleVersions({
      db,
      notifier: { versionFetched: async (e) => void events.push(e.versionId) },
    });
    expect(events).toContain(versionId);

    const calls: string[][] = [];
    const resumed = await ingestVersion({ ...deps(), embedder: fakeEmbedder(calls) }, versionId, {
      isLastAttempt: false,
    });
    expect(resumed).toEqual({ outcome: "resumed" });
    expect(calls).toHaveLength(0);
    expect((await versionOf(versionId))?.status).toBe("active");
    expect(await hasPendingVersions(db, sourceId)).toBe(false);
  });

  test("il job di una versione superata da una più recente finisce come superseded", async () => {
    const first = await fetchedPage(MENU);
    const second = await newVersionOf(first, MENU.replace("12 €", "13 €"));
    await ingestVersion(deps(), second, { isLastAttempt: false });
    const late = await ingestVersion(deps(), first, { isLastAttempt: false });
    expect(late.outcome).toBe("superseded");
    expect((await versionOf(first))?.status).toBe("superseded");
    expect((await versionOf(second))?.status).toBe("active");
  });

  test("una pagina senza testo fallisce subito, senza ritentare", async () => {
    const versionId = await fetchedPage(
      "<html><body><nav>Home</nav><img src='menu.jpg'></body></html>",
    );
    const result = await ingestVersion(deps(), versionId, { isLastAttempt: false });
    expect(result.outcome).toBe("failed");
    const version = await versionOf(versionId);
    expect(version?.status).toBe("failed");
    expect(version?.error).toContain("nessun testo");
  });

  test("un errore temporaneo si ritenta; all'ultimo tentativo la versione fallisce", async () => {
    const versionId = await fetchedPage(MENU);
    const broken: FileStorage = {
      ...storage,
      get: async () => {
        throw new Error("storage non raggiungibile");
      },
    };
    await expect(
      ingestVersion({ ...deps(), storage: broken }, versionId, { isLastAttempt: false }),
    ).rejects.toThrow();
    expect((await versionOf(versionId))?.status).toBe("processing");

    await expect(
      ingestVersion({ ...deps(), storage: broken }, versionId, { isLastAttempt: true }),
    ).rejects.toThrow();
    const version = await versionOf(versionId);
    expect(version?.status).toBe("failed");
    expect(version?.error).toContain("storage non raggiungibile");
  });

  test("una versione bloccata in processing da più di 30 minuti si rinotifica", async () => {
    const stuck = await fetchedPage(MENU);
    const recent = await fetchedPage(MENU);
    for (const [id, minutes] of [
      [stuck, 40],
      [recent, 20],
    ] as const) {
      await db
        .update(documentVersions)
        .set({ status: "processing", createdAt: sql`now() - make_interval(mins => ${minutes})` })
        .where(eq(documentVersions.id, id));
    }

    const events: string[] = [];
    await renotifyStaleVersions({
      db,
      notifier: { versionFetched: async (e) => void events.push(e.versionId) },
    });
    expect(events).toContain(stuck);
    expect(events).not.toContain(recent);
  });
});

describe("chiave del testo pulito", () => {
  test("sta accanto al file originale, con estensione .md", () => {
    expect(cleanTextKeyOf("src-1/ver-1.html")).toBe("src-1/ver-1.md");
    expect(cleanTextKeyOf("src-1/ver-1.pdf")).toBe("src-1/ver-1.md");
  });
});
