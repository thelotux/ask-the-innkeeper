/**
 * Chat on the local Postgres with fake models: no calls to OpenRouter.
 * Each test creates its own site and conversations and deletes only those.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  answerQuestion,
  type ChatDeps,
  type ChatEvent,
  ConversationNotFoundError,
  createConversation,
  failStaleStreamingMessages,
  getConversation,
} from "@modules/chat";
import { conversations, messageCitations, messages } from "@modules/chat/infra/schema";
import { cleanTextKeyOf, noopVersionNotifier, registerVersion } from "@modules/documents";
import { documentVersions } from "@modules/documents/infra/schema";
import { ingestVersion } from "@modules/ingestion";
import type { DayHours, OpeningHours } from "@modules/sources";
import { sourceLocations, sources } from "@modules/sources/infra/schema";
import type { EmbeddingProvider } from "@platform/ai/embeddings";
import type { LlmProvider, LlmRequest } from "@platform/ai/llm";
import type { RerankProvider } from "@platform/ai/rerank";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import {
  createSupabaseFileStorage,
  type FileStorage,
  loadStorageEnv,
} from "@platform/storage/file-storage";
import { asc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import { buildApi } from "../../src/apps/api/app";

const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: 4 });
const db = database.db;
let storage: FileStorage;
const createdSources: string[] = [];
const createdConversations: string[] = [];

beforeAll(async () => {
  storage = await createSupabaseFileStorage(loadStorageEnv());
});

afterEach(async () => {
  if (createdConversations.length > 0) {
    await db.delete(conversations).where(inArray(conversations.id, createdConversations));
    createdConversations.length = 0;
  }
  if (createdSources.length > 0) {
    const rows = await db
      .select({ key: documentVersions.storageKey })
      .from(documentVersions)
      .where(inArray(documentVersions.sourceId, createdSources));
    await storage.remove(rows.flatMap((r) => [r.key, cleanTextKeyOf(r.key)]));
    await db.delete(sources).where(inArray(sources.id, createdSources));
    createdSources.length = 0;
  }
});

afterAll(async () => {
  await database.close();
});

const embedder: EmbeddingProvider = {
  provider: "openrouter",
  model: "openai/text-embedding-3-small",
  dimension: 1536,
  embedDocuments: async (texts) => texts.map(() => Array.from({ length: 1536 }, () => 1)),
  embedQuery: async () => Array.from({ length: 1536 }, () => 1),
};

/** Ranks the test site's chunks with the word "Pastora" first. */
const reranker: RerankProvider = {
  model: "rerank-finto",
  rerank: async (_q, docs, topN) =>
    docs
      .map((doc, index) => ({ index, score: doc.includes("Pastora di prova") ? 0.9 : 0.01 }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topN),
};

/** A fake model that responds with the given pieces and records the requests. */
const everyDay = (day: DayHours): OpeningHours => ({
  lun: day,
  mar: day,
  mer: day,
  gio: day,
  ven: day,
  sab: day,
  dom: day,
});

function fakeLlm(
  parts: string[],
  options: { failAfter?: number; pauseAfter?: number; finishReason?: string | null } = {},
) {
  const requests: LlmRequest[] = [];
  const llm: LlmProvider = {
    model: "llm-finto",
    async *stream(request) {
      requests.push(request);
      for (const [i, text] of parts.entries()) {
        if (options.failAfter === i) throw new Error("provider giù");
        if (options.pauseAfter === i) {
          await new Promise((_, reject) =>
            request.signal?.addEventListener("abort", () => reject(new Error("annullata"))),
          );
        }
        yield { type: "text", text };
      }
      yield {
        type: "done",
        finishReason: options.finishReason === undefined ? "stop" : options.finishReason,
        usage: { promptTokens: 100, completionTokens: 5 },
      };
    },
    generateObject: (async (request: LlmRequest) => {
      requests.push(request);
      return { value: { query: "prezzo della Pastora di prova", keywords: [], properNouns: [] } };
    }) as unknown as LlmProvider["generateObject"],
  };
  return { llm, requests };
}

async function siteWithMenu() {
  const root = `https://test-${crypto.randomUUID().slice(0, 8)}.example`;
  const [source] = await db
    .insert(sources)
    .values({ restaurantName: "Osteria di prova", rootUrl: `${root}/` })
    .returning({ id: sources.id });
  if (!source) throw new Error("sito non creato");
  createdSources.push(source.id);
  const saved = await registerVersion(
    { db, storage, notifier: noopVersionNotifier },
    {
      sourceId: source.id,
      crawlRunId: null,
      url: `${root}/menu`,
      title: "Menu",
      kind: "html",
      contentType: "text/html; charset=utf-8",
      httpStatus: 200,
      contentHash: crypto.randomUUID(),
      body: new TextEncoder().encode(
        "<html><body><main><h1>Menu</h1><h2>Secondi</h2><p>Agnello alla Pastora di prova, 10 euro.</p></main></body></html>",
      ),
      fetchedAt: new Date(),
    },
  );
  if (saved.outcome !== "created") throw new Error("versione non creata");
  await ingestVersion(
    {
      db,
      storage,
      embedder,
      pdfReader: {
        model: "lettore-finto",
        read: async () => {
          throw new Error("nessun PDF in questo test");
        },
      },
    },
    saved.versionId,
    { isLastAttempt: true },
  );
  return `${root}/menu`;
}

async function newConversation() {
  const { id } = await createConversation(db, { userId: null });
  createdConversations.push(id);
  return id;
}

function depsWith(answerer: LlmProvider, rewriter?: LlmProvider): ChatDeps {
  return { db, embedder, reranker, rewriter: rewriter ?? fakeLlm([]).llm, answerer };
}

async function ask(deps: ChatDeps, conversationId: string, question: string, signal?: AbortSignal) {
  const events: ChatEvent[] = [];
  await answerQuestion(
    deps,
    { conversationId, userId: null, question, signal: signal ?? new AbortController().signal },
    (e) => events.push(e),
  );
  return events;
}

async function messagesOf(conversationId: string) {
  return db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.seq));
}

describe("chat", () => {
  test("risponde in streaming, salva risposta, richiesta di ricerca e citazioni", async () => {
    const url = await siteWithMenu();
    const conversationId = await newConversation();
    const answerer = fakeLlm(["La pecora costa ", "10 euro."]);
    const events = await ask(depsWith(answerer.llm), conversationId, "quanto costa la pecora?");

    expect(events.map((e) => e.type)).toEqual(["start", "sources", "delta", "delta", "done"]);
    const sourcesEvent = events.find((e) => e.type === "sources");
    if (sourcesEvent?.type !== "sources") throw new Error("manca sources");
    expect(sourcesEvent.sources[0]).toMatchObject({ marker: 1, url });
    const done = events.at(-1);
    expect(done).toMatchObject({
      type: "done",
      status: "completed",
      citations: [{ marker: 1, url }],
    });

    // Given to the model: excerpts without numbers or URLs, and the question.
    const prompt = answerer.requests[0]?.messages.at(-1)?.content ?? "";
    expect(prompt).toContain('<sito ristorante="Osteria di prova">');
    expect(prompt).not.toContain(url);
    expect(prompt).toContain("Domanda: quanto costa la pecora?");

    const [question, answer] = await messagesOf(conversationId);
    expect(question).toMatchObject({ seq: 1, role: "user", status: "completed" });
    expect(answer).toMatchObject({
      seq: 2,
      role: "assistant",
      status: "completed",
      content: "La pecora costa 10 euro.",
      promptId: "chat-answer",
      promptVersion: 14,
      searchRequest: { query: "quanto costa la pecora?", source: "original", maxPerRestaurant: 3 },
      usage: { answer: { promptTokens: 100, completionTokens: 5 } },
    });
    expect(answer?.timings?.firstTokenMs).toBeGreaterThanOrEqual(0);
    const citations = await db
      .select()
      .from(messageCitations)
      .where(eq(messageCitations.messageId, answer?.id ?? ""));
    expect(citations).toMatchObject([{ marker: 1, url, heading: "Menu › Secondi" }]);
  });

  test("nei follow-up riscrive la domanda con lo storico", async () => {
    await siteWithMenu();
    const conversationId = await newConversation();
    const rewriter = fakeLlm([]);
    const answerer = fakeLlm(["10 euro."]);
    const deps = depsWith(answerer.llm, rewriter.llm);
    await ask(deps, conversationId, "avete la pecora?");
    const events = await ask(deps, conversationId, "e quanto costa?");

    expect(rewriter.requests).toHaveLength(1);
    expect(rewriter.requests[0]?.messages[0]?.content).toContain("Utente: avete la pecora?");
    const sourcesEvent = events.find((e) => e.type === "sources");
    expect(sourcesEvent).toMatchObject({
      searchRequest: { query: "prezzo della Pastora di prova", source: "rewrite" },
    });
    // The answering model sees the user's question and what it means in the conversation.
    expect(answerer.requests[0]?.messages.at(-1)?.content).not.toContain("vuol dire:");
    expect(answerer.requests[1]?.messages.at(-1)?.content).toContain(
      "Domanda: e quanto costa?\n(nella conversazione vuol dire: prezzo della Pastora di prova)",
    );
    expect((await messagesOf(conversationId)).map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });

  test("se il client si disconnette si salva il testo fin lì come interrotto", async () => {
    await siteWithMenu();
    const conversationId = await newConversation();
    const controller = new AbortController();
    const answerer = fakeLlm(["Prima parte", " seconda parte"], { pauseAfter: 1 });
    const done = ask(depsWith(answerer.llm), conversationId, "pecora?", controller.signal);
    await Bun.sleep(100);
    controller.abort();
    const events = await done;

    expect(events.at(-1)).toMatchObject({ type: "done", status: "interrupted" });
    const answer = (await messagesOf(conversationId))[1];
    expect(answer).toMatchObject({ status: "interrupted", content: "Prima parte" });
  });

  test("se il modello si rompe la risposta è fallita, con l'errore salvato", async () => {
    await siteWithMenu();
    const conversationId = await newConversation();
    const events = await ask(
      depsWith(fakeLlm(["Inizio", "resto"], { failAfter: 1 }).llm),
      conversationId,
      "pecora?",
    );
    expect(events.at(-1)).toMatchObject({ type: "done", status: "failed" });
    const answer = (await messagesOf(conversationId))[1];
    expect(answer).toMatchObject({ status: "failed", content: "Inizio" });
    expect(answer?.error).toContain("provider giù");
  });

  test("se il modello finisce i token o il flusso si chiude prima, la risposta è interrotta", async () => {
    await siteWithMenu();
    const conversationId = await newConversation();
    for (const finishReason of ["length", null]) {
      const events = await ask(
        depsWith(fakeLlm(["Antipasti: uno, du"], { finishReason }).llm),
        conversationId,
        "quali antipasti?",
      );
      expect(events.at(-1)).toMatchObject({ type: "done", status: "interrupted" });
      const answer = (await messagesOf(conversationId)).at(-1);
      expect(answer).toMatchObject({ status: "interrupted", content: "Antipasti: uno, du" });
      expect(answer?.error).toContain("risposta troncata");
    }
  });

  test("se il modello non trova l'informazione la risposta non ha fonti", async () => {
    await siteWithMenu();
    const conversationId = await newConversation();
    const events = await ask(
      depsWith(fakeLlm(["Non trovo questa informazione sul sito del ristorante."]).llm),
      conversationId,
      "pecora a domicilio?",
    );
    expect(events.at(-1)).toMatchObject({ type: "done", status: "completed", citations: [] });
  });

  test("nello storico le risposte vecchie arrivano senza numeri di citazione", async () => {
    await siteWithMenu();
    const conversationId = await newConversation();
    await ask(depsWith(fakeLlm(["Costa 10 euro [1]."]).llm), conversationId, "pecora?");
    const answerer = fakeLlm(["ok"]);
    await ask(depsWith(answerer.llm), conversationId, "e il resto?");
    const history = answerer.requests[0]?.messages ?? [];
    expect(history[1]).toEqual({ role: "assistant", content: "Costa 10 euro." });
  });

  test("una risposta senza testo (token esauriti) è fallita, non completata", async () => {
    await siteWithMenu();
    const conversationId = await newConversation();
    const answerer = fakeLlm([]);
    const events = await ask(depsWith(answerer.llm), conversationId, "pecora?");
    expect(events.at(-1)).toMatchObject({ type: "done", status: "failed" });
    expect((await messagesOf(conversationId))[1]?.error).toContain("non ha prodotto testo");
    // The answer reasons briefly: more complete lists without too long a wait.
    expect(answerer.requests[0]?.reasoning).toBe("low");
  });

  test("una domanda che nomina una città dà al modello le sedi con l'indirizzo", async () => {
    const url = await siteWithMenu();
    const [source] = await db
      .select({ id: sources.id })
      .from(sources)
      .where(eq(sources.rootUrl, url.replace("/menu", "/")));
    // Made-up city: it doesn't clash with the locations of the development sites.
    const city = `Roccaprova${crypto.randomUUID().slice(0, 6)}`;
    await db.insert(sourceLocations).values({
      sourceId: source?.id ?? "",
      name: "Osteria al Colle",
      city,
      address: "Via Alta 3",
      cuisine: ["pesce"],
      openingHours: {
        ...everyDay({ status: "unknown", slots: [] }),
        dom: { status: "closed", slots: [] },
      },
      hoursNote: "Aperto solo d'estate.",
    });
    const conversationId = await newConversation();
    const answerer = fakeLlm(["All'Osteria al Colle."]);
    await ask(depsWith(answerer.llm), conversationId, `dove mangio la pecora a ${city}?`);

    expect(answerer.requests[0]?.messages.at(-1)?.content).toContain(
      `- Osteria al Colle (ristorante Osteria di prova), Via Alta 3, ${city}`,
    );
    const prompt = answerer.requests[0]?.messages.at(-1)?.content ?? "";
    expect(prompt).toContain("  Cucina: pesce\n  Orari: lun non indicato,");
    expect(prompt).toContain("dom chiuso\n  Nota sugli orari: Aperto solo d'estate.");
    // The model knows what day it is: needed for "oggi" and "stasera".
    expect(prompt).toMatch(/^Adesso: (lunedì|martedì|mercoledì|giovedì|venerdì|sabato|domenica) /);
    // With a city, only that city's cards.
    expect(prompt.match(/^- /gm)).toHaveLength(1);
    expect((await messagesOf(conversationId))[1]?.searchRequest?.locations).toEqual([
      "Osteria di prova · Osteria al Colle",
    ]);
  });

  test("i chiusi vanno al modello solo se si cerca per tipo di cucina", async () => {
    const city = `Roccaprova${crypto.randomUUID().slice(0, 6)}`;
    for (const status of ["open", "closed"] as const) {
      const url = await siteWithMenu();
      const [source] = await db
        .select({ id: sources.id })
        .from(sources)
        .where(eq(sources.rootUrl, url.replace("/menu", "/")));
      // Two different restaurants: with a single one the closed ones are always shown.
      await db
        .update(sources)
        .set({ restaurantName: `Osteria di prova ${status}` })
        .where(eq(sources.id, source?.id ?? ""));
      await db.insert(sourceLocations).values({
        sourceId: source?.id ?? "",
        name: `Sede ${status}`,
        city,
        cuisine: ["pesce"],
        openingHours: everyDay({ status, slots: [] }),
      });
    }
    const promptFor = async (question: string) => {
      const answerer = fakeLlm(["ok"]);
      await ask(depsWith(answerer.llm), await newConversation(), question);
      return answerer.requests[0]?.messages.at(-1)?.content ?? "";
    };
    expect(await promptFor(`ristoranti di pesce aperti il lunedì a ${city}?`)).toContain(
      "Chiusi:\n- Sede closed",
    );
    const generic = await promptFor(`ristoranti aperti il lunedì a ${city}?`);
    expect(generic).toContain("Aperti:\n- Sede open");
    expect(generic).not.toContain("Chiusi:");
  });

  test("riscrittura fallita: vale la città dell'ultima domanda, non quella di prima", async () => {
    const url = await siteWithMenu();
    const [source] = await db
      .select({ id: sources.id })
      .from(sources)
      .where(eq(sources.rootUrl, url.replace("/menu", "/")));
    const code = crypto.randomUUID().slice(0, 6);
    await db.insert(sourceLocations).values(
      ["Primaprova", "Dopoprova"].map((city) => ({
        sourceId: source?.id ?? "",
        name: `Sede ${city}`,
        city: `${city}${code}`,
        address: null,
      })),
    );
    const brokenRewriter: LlmProvider = {
      ...fakeLlm([]).llm,
      generateObject: async () => {
        throw new Error("tempo scaduto");
      },
    };
    const conversationId = await newConversation();
    const deps = depsWith(fakeLlm(["ok"]).llm, brokenRewriter);
    await ask(deps, conversationId, `dove mangio a Primaprova${code}?`);
    await ask(deps, conversationId, `e a Dopoprova${code}?`);
    expect((await messagesOf(conversationId))[3]?.searchRequest).toMatchObject({
      source: "fallback",
      locations: ["Osteria di prova · Sede Dopoprova"],
    });
  });

  test("le risposte fallite non entrano nello storico", async () => {
    await siteWithMenu();
    const conversationId = await newConversation();
    await ask(depsWith(fakeLlm(["x"], { failAfter: 0 }).llm), conversationId, "domanda persa");
    const rewriter = fakeLlm([]);
    await ask(depsWith(fakeLlm(["ok"]).llm, rewriter.llm), conversationId, "nuova domanda");
    // The history is empty: it is like a first message, so no rewrite.
    expect(rewriter.requests).toHaveLength(0);
  });

  test("una conversazione inesistente si rifiuta prima di emettere eventi", async () => {
    const events: ChatEvent[] = [];
    await expect(
      answerQuestion(
        depsWith(fakeLlm(["x"]).llm),
        {
          conversationId: crypto.randomUUID(),
          userId: null,
          question: "q",
          signal: new AbortController().signal,
        },
        (e) => events.push(e),
      ),
    ).rejects.toBeInstanceOf(ConversationNotFoundError);
    expect(events).toEqual([]);
  });

  test("la conversazione si rilegge con i messaggi e le citazioni", async () => {
    const url = await siteWithMenu();
    const conversationId = await newConversation();
    await ask(depsWith(fakeLlm(["10 euro."]).llm), conversationId, "pecora?");
    const view = await getConversation(db, conversationId, null);
    expect(view?.title).toBe("pecora?");
    expect(view?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(view?.messages[1]?.citations).toEqual([
      { marker: 1, url, heading: "Menu › Secondi", available: true },
    ]);
  });

  test("le risposte rimaste in streaming da più di 5 minuti diventano fallite", async () => {
    const conversationId = await newConversation();
    const [stuck, recent] = await db
      .insert(messages)
      .values([
        {
          conversationId,
          seq: 1,
          role: "assistant",
          status: "streaming",
          createdAt: sql`now() - interval '10 minutes'`,
        },
        { conversationId, seq: 2, role: "assistant", status: "streaming" },
      ])
      .returning({ id: messages.id });
    expect(await failStaleStreamingMessages(db)).toBeGreaterThanOrEqual(1);
    const rows = await messagesOf(conversationId);
    expect(rows.find((r) => r.id === stuck?.id)?.status).toBe("failed");
    expect(rows.find((r) => r.id === recent?.id)?.status).toBe("streaming");
  });
});

describe("API della chat", () => {
  const app = () =>
    buildApi({
      logger: pino({ level: "silent" }),
      readinessChecks: {},
      adminToken: "t".repeat(32),
      chat: depsWith(fakeLlm(["Costa ", "10 euro."]).llm),
    });
  const auth = { authorization: `Bearer ${"t".repeat(32)}` };

  test("la pagina di prova è servita su /chat", async () => {
    const response = await app().inject({ method: "GET", url: "/chat" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.headers["content-security-policy"]).toContain("connect-src 'self'");
    expect(response.body).toContain("/conversations");
  });

  test("senza token 401, conversazione sconosciuta 404, domanda vuota 400", async () => {
    const api = app();
    expect((await api.inject({ method: "POST", url: "/conversations" })).statusCode).toBe(401);
    const unknown = await api.inject({
      method: "POST",
      url: `/conversations/${crypto.randomUUID()}/messages`,
      headers: auth,
      payload: { question: "ciao" },
    });
    expect(unknown.statusCode).toBe(404);
    const created = await api.inject({ method: "POST", url: "/conversations", headers: auth });
    const { conversationId } = created.json();
    createdConversations.push(conversationId);
    const empty = await api.inject({
      method: "POST",
      url: `/conversations/${conversationId}/messages`,
      headers: auth,
      payload: { question: "  " },
    });
    expect(empty.statusCode).toBe(400);
  });

  test("la risposta arriva come eventi SSE e poi si rilegge la conversazione", async () => {
    await siteWithMenu();
    const api = app();
    const created = await api.inject({ method: "POST", url: "/conversations", headers: auth });
    expect(created.statusCode).toBe(201);
    const { conversationId } = created.json();
    createdConversations.push(conversationId);

    const response = await api.inject({
      method: "POST",
      url: `/conversations/${conversationId}/messages`,
      headers: auth,
      payload: { question: "quanto costa la pecora?" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    const types = [...response.body.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
    expect(types).toEqual(["start", "sources", "delta", "delta", "done"]);
    expect(response.body).toContain('"status":"completed"');

    const view = await api.inject({
      method: "GET",
      url: `/conversations/${conversationId}`,
      headers: auth,
    });
    expect(view.json().messages[1]).toMatchObject({
      role: "assistant",
      content: "Costa 10 euro.",
      searchRequest: { query: "quanto costa la pecora?", source: "original" },
    });
    expect(view.json().messages[1].timings.totalMs).toBeGreaterThanOrEqual(0);
  });
});
