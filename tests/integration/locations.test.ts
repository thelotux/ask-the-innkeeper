/**
 * Restaurant locations: extraction (with a fake model), assignment to the chunks and search filter.
 * The cities are made up, so they don't clash with the locations of the development sites.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  cleanTextKeyOf,
  hasPendingVersions,
  noopVersionNotifier,
  registerVersion,
} from "@modules/documents";
import { documentVersions } from "@modules/documents/infra/schema";
import { extractLocations, ingestVersion } from "@modules/ingestion";
import { chunks } from "@modules/ingestion/infra/schema";
import { findMentionedLocations, questionScope, search } from "@modules/retrieval";
import { listLocations, type OpeningHours } from "@modules/sources";
import { crawlRuns, sourceLocations, sources } from "@modules/sources/infra/schema";
import type { EmbeddingProvider } from "@platform/ai/embeddings";
import type { LlmProvider } from "@platform/ai/llm";
import type { PdfReader } from "@platform/ai/pdf-reader";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import {
  createSupabaseFileStorage,
  type FileStorage,
  loadStorageEnv,
} from "@platform/storage/file-storage";
import { eq, inArray } from "drizzle-orm";
import {
  enqueueLocationsWhenIdle,
  recoverMissedLocations,
} from "../../src/apps/worker/locations-trigger";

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

/** "Bag of words" embeddings: texts with words in common are close. */
const embedder: EmbeddingProvider = (() => {
  const vectorOf = (text: string) => {
    const vector = new Array<number>(1536).fill(0);
    for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
      let hash = 0;
      for (const char of word) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 1536;
      vector[hash] = (vector[hash] ?? 0) + 1;
    }
    vector[0] = (vector[0] ?? 0) + 0.01;
    return vector;
  };
  return {
    provider: "openrouter",
    model: "openai/text-embedding-3-small",
    dimension: 1536,
    embedDocuments: async (texts) => texts.map(vectorOf),
    embedQuery: async (text) => vectorOf(text),
  };
})();

const noPdfReader: PdfReader = {
  model: "lettore-finto",
  read: async () => {
    throw new Error("nessun PDF in questo test");
  },
};

type Extracted = {
  name: string;
  city: string;
  address: string | null;
  aliases: string[];
  cuisine?: string[];
  hours?: OpeningHours;
  hoursNote?: string | null;
};

/** A fake model that "finds" the given locations and records the message it received. */
function fakeLlm(locations: Extracted[], inputs: string[] = []): LlmProvider {
  return {
    model: "modello-finto",
    stream: () => {
      throw new Error("non usato");
    },
    generateObject: (async (request: { messages: { content: string }[] }) => {
      inputs.push(request.messages[0]?.content ?? "");
      const day = { status: "unknown", slots: [] };
      const hours = { lun: day, mar: day, mer: day, gio: day, ven: day, sab: day, dom: day };
      return {
        value: {
          locations: locations.map((l) => ({ cuisine: [], hours, hoursNote: null, ...l })),
        },
      };
    }) as unknown as LlmProvider["generateObject"],
  };
}

const tag = crypto.randomUUID().slice(0, 6);
/** Made-up cities, unique per run. */
const NORD = `Vallescura${tag}`;
const SUD = `Montebruno${tag}`;

async function newSite(name: string) {
  const root = `https://test-${crypto.randomUUID().slice(0, 8)}.example`;
  const [source] = await db
    .insert(sources)
    .values({ restaurantName: name, rootUrl: `${root}/` })
    .returning({ id: sources.id });
  if (!source) throw new Error("sito non creato");
  createdSources.push(source.id);
  return { id: source.id, root };
}

async function addPage(
  site: { id: string; root: string },
  path: string,
  title: string,
  html: string,
) {
  const saved = await registerVersion(
    { db, storage, notifier: noopVersionNotifier },
    {
      sourceId: site.id,
      crawlRunId: null,
      url: `${site.root}${path}`,
      title,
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
    { isLastAttempt: true },
  );
  if (result.outcome !== "active") throw new Error(`ingestion: ${result.outcome}`);
  return saved.versionId;
}

const LONG = "Cucina di terra con prodotti del territorio, pasta fatta a mano ogni mattina.";

/** A chain with two locations: one menu per location and a page about its history. */
async function chain() {
  const site = await newSite(`Catena ${tag}`);
  await addPage(
    site,
    `/menu-${NORD.toLowerCase()}`,
    `Menu ${NORD}`,
    `<h2>Arrosticini</h2><p>Arrosticini di pecora 1,30 euro al pezzo. ${LONG}</p>`,
  );
  await addPage(
    site,
    `/menu-${SUD.toLowerCase()}`,
    `Menu ${SUD}`,
    `<h2>Arrosticini</h2><p>Arrosticini di pecora 1,60 euro al pezzo. ${LONG}</p>`,
  );
  await addPage(
    site,
    "/storia",
    "Chi siamo",
    `<h2>La storia</h2><p>Arrosticini e brace dal 1990, una famiglia di pastori. ${LONG}</p>`,
  );
  return site;
}

const locationsOfChain: Extracted[] = [
  { name: `Catena ${NORD}`, city: NORD, address: "Via Roma 1", aliases: [] },
  { name: `Catena ${SUD}`, city: SUD, address: null, aliases: [`Betulle ${tag}`] },
];

async function chunkPlaces(sourceId: string) {
  const rows = await db
    .select({ heading: chunks.heading, locationId: chunks.locationId, content: chunks.content })
    .from(chunks)
    .where(eq(chunks.sourceId, sourceId));
  const locations = await listLocations(db, sourceId);
  const nameOf = (id: string | null) => locations.find((l) => l.id === id)?.city ?? null;
  return rows.map((r) => ({
    price: r.content.match(/\d,\d0/)?.[0] ?? "storia",
    city: nameOf(r.locationId),
  }));
}

describe("sedi di un ristorante", () => {
  test("il modello legge il sito; ogni chunk va alla sua sede, la storia a tutto il ristorante", async () => {
    const site = await chain();
    const inputs: string[] = [];
    const result = await extractLocations({ db, llm: fakeLlm(locationsOfChain, inputs) }, site.id);

    expect(result).toMatchObject({ outcome: "done", assignedChunks: 2, totalChunks: 3 });
    expect(inputs[0]).toContain(`Ristorante: Catena ${tag}`);
    expect(inputs[0]).toContain("1,60 euro");
    expect((await listLocations(db, site.id)).map((l) => l.city).sort()).toEqual(
      [SUD, NORD].sort(),
    );
    expect((await chunkPlaces(site.id)).sort((a, b) => a.price.localeCompare(b.price))).toEqual([
      { price: "1,30", city: NORD },
      { price: "1,60", city: SUD },
      { price: "storia", city: null },
    ]);
  });

  test("cucina e orari si salvano ripuliti; la domanda generica riceve la scheda", async () => {
    const site = await chain();
    const open = { status: "open" as const, slots: [{ open: "12:00", close: "15:00" }] };
    const bad = { status: "open" as const, slots: [{ open: "mezzogiorno", close: null }] };
    const closed = { status: "closed" as const, slots: [] };
    const hours = { lun: closed, mar: open, mer: open, gio: open, ven: open, sab: bad, dom: open };
    const [first, second] = locationsOfChain as [Extracted, Extracted];
    const llm = fakeLlm([{ ...first, cuisine: ["pesce"], hours }, second]);
    await extractLocations({ db, llm }, site.id);

    const { cards, locations, maxPerSource } = await questionScope(db, "chi è aperto domenica?");
    expect(locations).toEqual([]);
    expect(maxPerSource).toBe(3);
    const mine = cards.filter((c) => c.sourceId === site.id);
    expect(mine.find((c) => c.city === NORD)).toMatchObject({
      cuisine: ["pesce"],
      openingHours: { lun: closed, dom: open, sab: { status: "open", slots: [] } },
    });
    // Nothing is known about any day: no hours, not "closed".
    expect(mine.find((c) => c.city === SUD)?.openingHours).toBeNull();

    // A restaurant by cuisine type: search only those that declare it...
    const pesce = await questionScope(db, "quali ristoranti di pesce sono aperti il lunedì?");
    const idOf = (city: string) => mine.find((c) => c.city === city)?.id ?? "";
    expect(pesce.searchIn).toContain(idOf(NORD));
    expect(pesce.searchIn).not.toContain(idOf(SUD));
    // ... while anyone can have a dish.
    expect((await questionScope(db, "chi fa la frittura di pesce?")).searchIn).toEqual([]);

    // A named restaurant: only its cards, and no limit.
    const named = await questionScope(db, `che orari fa Catena ${tag}?`);
    expect(new Set(named.cards.map((c) => c.sourceId))).toEqual(new Set([site.id]));
    expect(named.maxPerSource).toBeUndefined();

    // A city carried over from the conversation doesn't hide the named restaurant.
    const other = await newSite(`Locanda ${tag}`);
    const place = { name: "Locanda", city: `Pianura${tag}`, address: null, aliases: [] };
    await db.insert(sourceLocations).values({ ...place, sourceId: other.id });
    const moved = await questionScope(db, `Locanda ${tag} a ${NORD} è aperta?`);
    expect(moved.locations).toEqual([]);
    expect(moved.cards.map((c) => c.sourceId)).toEqual([other.id]);
  });

  test("una nuova estrazione sostituisce le sedi; le pagine nuove prendono la sede subito", async () => {
    const site = await chain();
    await extractLocations({ db, llm: fakeLlm(locationsOfChain) }, site.id);
    // The site now has a single location: all chunks apply to the whole restaurant again.
    await extractLocations({ db, llm: fakeLlm([locationsOfChain[0] as Extracted]) }, site.id);
    expect(await listLocations(db, site.id)).toHaveLength(1);
    expect((await chunkPlaces(site.id)).every((c) => c.city === null)).toBe(true);

    await extractLocations({ db, llm: fakeLlm(locationsOfChain) }, site.id);
    await addPage(
      site,
      "/orari-betulle",
      `Orari Betulle ${tag}`,
      `<h2>Orari</h2><p>Aperti la sera dalle 19 alle 24 tutti i giorni. ${LONG}</p>`,
    );
    const orari = (await chunkPlaces(site.id)).filter((c) => c.price === "storia" && c.city);
    expect(orari).toEqual([{ price: "storia", city: SUD }]);
    expect(await hasPendingVersions(db, site.id)).toBe(false);
  });

  test("una domanda che nomina una città cerca solo lì: altre sedi e altri ristoranti esclusi", async () => {
    const site = await chain();
    await extractLocations({ db, llm: fakeLlm(locationsOfChain) }, site.id);
    // Another restaurant, with a single location in the other city.
    const other = await newSite(`Trattoria ${tag}`);
    await addPage(
      other,
      "/menu",
      "Menu",
      `<h2>Arrosticini</h2><p>Arrosticini 1,40 euro. ${LONG}</p>`,
    );
    await extractLocations(
      { db, llm: fakeLlm([{ name: `Trattoria ${tag}`, city: NORD, address: null, aliases: [] }]) },
      other.id,
    );

    const places = await findMentionedLocations(db, `quanto costano gli arrosticini a ${SUD}?`);
    expect(places.map((p) => p.name)).toEqual([`Catena ${SUD}`]);
    expect((await findMentionedLocations(db, `e alle betulle ${tag}?`)).map((p) => p.city)).toEqual(
      [SUD],
    );

    const result = await search({ db, embedder }, "quanto costano gli arrosticini", {
      strategy: "hybrid",
      sourceIds: [site.id, other.id],
      locationIds: places.map((p) => p.id),
    });
    const found = result.hits.map(
      (h) => `${h.locationName ?? h.restaurantName}: ${h.content.match(/\d,\d0|storia|1990/)?.[0]}`,
    );
    expect(found.sort()).toEqual([`Catena ${SUD}: 1,60`, `Catena ${tag}: 1990`].sort());

    // No city: everything.
    const all = await search({ db, embedder }, "quanto costano gli arrosticini", {
      strategy: "hybrid",
      sourceIds: [site.id, other.id],
    });
    expect(all.hits).toHaveLength(4);
  });

  test("l'estrazione si accoda solo a crawl e ingestion finiti, non dopo ogni pagina", async () => {
    const site = await chain();
    const queued: string[] = [];
    const deps = { db, locations: { enqueue: async (id: string) => void queued.push(id) } };
    const [run] = await db
      .insert(crawlRuns)
      .values({ sourceId: site.id, status: "running" })
      .returning({ id: crawlRuns.id });

    // All pages are processed, but the crawl will bring more.
    expect(await enqueueLocationsWhenIdle(deps, site.id, { changed: true })).toBe(false);
    await db
      .update(crawlRuns)
      .set({ status: "completed" })
      .where(eq(crawlRuns.id, run?.id ?? ""));
    // A crawl with nothing new extracts the locations only if the site has never had them.
    expect(await enqueueLocationsWhenIdle(deps, site.id, { changed: false })).toBe(true);
    await extractLocations({ db, llm: fakeLlm(locationsOfChain) }, site.id);
    expect(await enqueueLocationsWhenIdle(deps, site.id, { changed: false })).toBe(false);
    expect(await enqueueLocationsWhenIdle(deps, site.id, { changed: true })).toBe(true);
    expect(queued).toEqual([site.id, site.id]);
  });

  test("un'estrazione saltata si recupera, ma solo a sito fermo e una volta sola", async () => {
    const site = await chain();
    const recovered = async () => {
      const queued: string[] = [];
      // The development sites are in the same database: only look at this one.
      await recoverMissedLocations({
        db,
        locations: { recover: async (id) => queued.push(id) > 0 },
      });
      return queued.filter((id) => id === site.id).length;
    };

    // The last page failed for good, so nobody queued the extraction.
    const [last] = await db
      .select({ id: documentVersions.id })
      .from(documentVersions)
      .where(eq(documentVersions.sourceId, site.id))
      .limit(1);
    const lastPage = eq(documentVersions.id, last?.id ?? "");
    await db.update(documentVersions).set({ status: "processing" }).where(lastPage);
    expect(await recovered()).toBe(0);
    await db.update(documentVersions).set({ status: "failed" }).where(lastPage);
    expect(await recovered()).toBe(1);

    const [run] = await db
      .insert(crawlRuns)
      .values({ sourceId: site.id, status: "running" })
      .returning({ id: crawlRuns.id });
    expect(await recovered()).toBe(0);
    await db
      .update(crawlRuns)
      .set({ status: "failed" })
      .where(eq(crawlRuns.id, run?.id ?? ""));
    expect(await recovered()).toBe(1);

    await extractLocations({ db, llm: fakeLlm(locationsOfChain) }, site.id);
    expect(await recovered()).toBe(0);
    // A page activated while the model was reading the others still has to be looked at.
    await db
      .update(sources)
      .set({ locationsExtractedAt: new Date(Date.now() - 3_600_000) })
      .where(eq(sources.id, site.id));
    expect(await recovered()).toBe(1);
  });
});
