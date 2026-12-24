/**
 * Hybrid search on the local Postgres. The pages go through the real ingestion with fake "bag of
 * words" embeddings (same words → close vectors), for the same configured model.
 * Each search is limited to the sites created by the test, which deletes only those.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { cleanTextKeyOf, noopVersionNotifier, registerVersion } from "@modules/documents";
import { documents, documentVersions } from "@modules/documents/infra/schema";
import { ingestVersion } from "@modules/ingestion";
import { EmbeddingModelMismatchError, search } from "@modules/retrieval";
import { sources } from "@modules/sources/infra/schema";
import type { EmbeddingProvider } from "@platform/ai/embeddings";
import type { PdfReader } from "@platform/ai/pdf-reader";
import type { RerankProvider } from "@platform/ai/rerank";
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

/** Each word goes into one of the 1536 dimensions: texts with words in common are close. */
function bagOfWordsEmbedder(): EmbeddingProvider {
  const vectorOf = (text: string) => {
    const vector = new Array<number>(1536).fill(0);
    for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
      let hash = 0;
      for (const char of word) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 1536;
      vector[hash] = (vector[hash] ?? 0) + 1;
    }
    vector[0] = (vector[0] ?? 0) + 0.01; // no null vectors
    return vector;
  };
  return {
    provider: "openrouter",
    model: "openai/text-embedding-3-small",
    dimension: 1536,
    embedDocuments: async (texts) => texts.map(vectorOf),
    embedQuery: async (text) => vectorOf(text),
  };
}

const embedder = bagOfWordsEmbedder();

/** A site with some pages already processed (active versions). */
async function siteWith(pages: Record<string, string>, name = "Osteria di prova") {
  const root = `https://test-${crypto.randomUUID().slice(0, 8)}.example`;
  const [source] = await db
    .insert(sources)
    .values({ restaurantName: name, rootUrl: `${root}/` })
    .returning({ id: sources.id });
  if (!source) throw new Error("sito non creato");
  createdSources.push(source.id);
  for (const [path, html] of Object.entries(pages)) {
    const saved = await registerVersion(
      { db, storage, notifier: noopVersionNotifier },
      {
        sourceId: source.id,
        crawlRunId: null,
        url: `${root}${path}`,
        title: path,
        kind: "html",
        contentType: "text/html; charset=utf-8",
        httpStatus: 200,
        contentHash: crypto.randomUUID(),
        body: new TextEncoder().encode(`<html><body><main>${html}</main></body></html>`),
        fetchedAt: new Date(),
      },
    );
    if (saved.outcome !== "created") throw new Error("versione non creata");
    const result = await ingestVersion(
      { db, storage, embedder, pdfReader: noPdfReader },
      saved.versionId,
      {
        isLastAttempt: true,
      },
    );
    if (result.outcome !== "active") throw new Error(`ingestion: ${result.outcome}`);
  }
  return source.id;
}

const MENU = `<h1>Menu</h1>
<h2>Vini</h2><p>Montepulciano d'Abruzzo rosso 18 euro. Trebbiano bianco 16 euro.</p>
<h2>Antipasti</h2><p>Pizza fritta con ventricina 4 euro. Arrosticini di pecora 1 euro al pezzo.</p>`;
const OLIO =
  "<h1>Olio</h1><p>Olio extravergine di oliva in bottiglia, etichetta verde, Chieti.</p>";

const noPdfReader: PdfReader = {
  model: "lettore-finto",
  read: async () => {
    throw new Error("nessun PDF in questo test");
  },
};

describe("ricerca ibrida", () => {
  test("trova il chunk giusto con vettori e testo, e dice da dove arriva", async () => {
    const sourceId = await siteWith({ "/menu": MENU, "/olio": OLIO });
    const result = await search({ db, embedder }, "pizza fritta", {
      sourceIds: [sourceId],
      strategy: "hybrid",
    });
    expect(result.hits[0]?.heading).toBe("Menu › Antipasti");
    expect(result.hits[0]?.denseRank).toBe(1);
    expect(result.hits[0]?.sparseRank).toBe(1);
    expect(result.reranked).toBe(false);
  });

  test("la ricerca testuale mette le parole in OR e toglie le parole vuote", async () => {
    const sourceId = await siteWith({ "/menu": MENU, "/olio": OLIO });
    // "avete" and "che" are not in the text: with AND it would find nothing.
    const result = await search({ db, embedder }, "che vini avete?", {
      sourceIds: [sourceId],
      strategy: "sparse",
    });
    // The "Vini" section is short and sits in the starters chunk, with its heading in the text.
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.content).toContain("**Vini**");
  });

  test("restano fuori pagine eliminate e siti non attivi", async () => {
    const kept = await siteWith({ "/menu": MENU });
    const paused = await siteWith({ "/menu": MENU });
    const withDeleted = await siteWith({ "/menu": MENU });
    await db.update(sources).set({ status: "paused" }).where(eq(sources.id, paused));
    await db
      .update(documents)
      .set({ deletedAt: new Date() })
      .where(eq(documents.sourceId, withDeleted));

    const result = await search({ db, embedder }, "pizza fritta", {
      sourceIds: [kept, paused, withDeleted],
      strategy: "hybrid",
    });
    expect(new Set(result.hits.map((h) => h.sourceId))).toEqual(new Set([kept]));
  });

  test("si cerca solo nella versione attiva della pagina", async () => {
    const sourceId = await siteWith({ "/menu": MENU });
    const [page] = await db
      .select({ url: documents.url })
      .from(documents)
      .where(eq(documents.sourceId, sourceId));
    const saved = await registerVersion(
      { db, storage, notifier: noopVersionNotifier },
      {
        sourceId,
        crawlRunId: null,
        url: page?.url ?? "",
        title: "/menu",
        kind: "html",
        contentType: "text/html; charset=utf-8",
        httpStatus: 200,
        contentHash: crypto.randomUUID(),
        body: new TextEncoder().encode(
          "<html><body><main><h1>Menu</h1><h2>Antipasti</h2><p>Pizza fritta 5 euro.</p></main></body></html>",
        ),
        fetchedAt: new Date(),
      },
    );
    if (saved.outcome !== "created") throw new Error("versione non creata");
    await ingestVersion({ db, storage, embedder, pdfReader: noPdfReader }, saved.versionId, {
      isLastAttempt: true,
    });

    const result = await search({ db, embedder }, "pizza fritta", {
      sourceIds: [sourceId],
      strategy: "hybrid",
    });
    expect(result.hits.map((h) => h.content)).toEqual(["Pizza fritta 5 euro."]);
  });

  test("il reranker riordina; se fallisce resta l'ordine della fusione", async () => {
    const sourceId = await siteWith({ "/menu": MENU, "/olio": OLIO });
    const lastFirst: RerankProvider = {
      model: "finto",
      rerank: async (_q, docs, topN) =>
        docs
          // Close scores (0.5–0.6): all pass the cutoff, only the reversed order matters.
          .map((_, index) => ({ index, score: 0.5 + index / (10 * docs.length) }))
          .reverse()
          .slice(0, topN),
    };
    const base = await search({ db, embedder }, "pizza fritta olio", {
      sourceIds: [sourceId],
      strategy: "hybrid",
    });
    const reranked = await search({ db, embedder, reranker: lastFirst }, "pizza fritta olio", {
      sourceIds: [sourceId],
    });
    expect(reranked.reranked).toBe(true);
    expect(reranked.hits.map((h) => h.id)).toEqual(base.hits.map((h) => h.id).reverse());
    expect(reranked.hits[0]?.rerankScore).not.toBeNull();

    const warnings: string[] = [];
    const broken: RerankProvider = {
      model: "rotto",
      rerank: async () => {
        throw new Error("timeout");
      },
    };
    const fallback = await search(
      { db, embedder, reranker: broken, onWarning: (m) => warnings.push(m) },
      "pizza fritta olio",
      { sourceIds: [sourceId] },
    );
    expect(fallback.reranked).toBe(false);
    expect(fallback.hits.map((h) => h.id)).toEqual(base.hits.map((h) => h.id));
    expect(warnings).toHaveLength(1);
  });

  test("dopo il rerank all'LLM passano solo i chunk sopra il taglio", async () => {
    const sourceId = await siteWith({ "/menu": MENU, "/olio": OLIO });
    const onlyFirst: RerankProvider = {
      model: "finto",
      rerank: async (_q, docs, topN) =>
        docs.map((_, index) => ({ index, score: index === 0 ? 0.9 : 0.1 })).slice(0, topN),
    };
    const result = await search({ db, embedder, reranker: onlyFirst }, "pizza fritta olio", {
      sourceIds: [sourceId],
    });
    expect(result.hits).toHaveLength(1);
    expect(result.discarded.length).toBeGreaterThan(0);
    expect(result.discarded.every((h) => h.rerankScore === 0.1)).toBe(true);
  });

  test("topK limita i risultati", async () => {
    const sourceId = await siteWith({ "/menu": MENU, "/olio": OLIO });
    const result = await search({ db, embedder }, "pizza olio vini", {
      sourceIds: [sourceId],
      strategy: "hybrid",
      topK: 1,
    });
    expect(result.hits).toHaveLength(1);
  });

  test("una domanda con un modello diverso dall'indice attivo viene rifiutata", async () => {
    const sourceId = await siteWith({ "/olio": OLIO });
    await expect(
      search({ db, embedder: { ...embedder, model: "altro/modello" } }, "olio", {
        sourceIds: [sourceId],
      }),
    ).rejects.toBeInstanceOf(EmbeddingModelMismatchError);
  });

  test("con il limite per ristorante un sito con molte pagine non esclude gli altri", async () => {
    const dish = (n: number) =>
      `<h1>Pizza fritta ${n}</h1><p>Pizza fritta pizza fritta, ${n} euro.</p>`;
    const big = await siteWith(
      Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`/pizza-${n}`, dish(n)])),
      "Grande",
    );
    const small = await siteWith({ "/menu": MENU }, "Piccolo");
    // The reranker prefers the big site, but keeps the other one above the cutoff too.
    const reranker: RerankProvider = {
      model: "finto",
      rerank: async (_query, texts, topN) =>
        texts
          .map((text, index) => ({ index, score: text.includes("ventricina") ? 0.5 : 0.9 }))
          .sort((a, b) => b.score - a.score)
          .slice(0, topN),
    };
    const options = { sourceIds: [big, small], topK: 4 };
    const free = await search({ db, embedder, reranker }, "pizza fritta", options);
    expect(new Set(free.hits.map((h) => h.sourceId))).toEqual(new Set([big]));

    for (const deps of [
      { db, embedder, reranker },
      { db, embedder },
    ]) {
      const limited = await search(deps, "pizza fritta", { ...options, maxPerSource: 3 });
      expect(limited.hits.filter((h) => h.sourceId === big)).toHaveLength(3);
      expect(limited.hits.filter((h) => h.sourceId === small)).toHaveLength(1);
    }
  });
});
