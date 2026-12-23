import { questionScope, type SearchHit, search } from "@modules/retrieval";
import { askedTime, withoutPlaces } from "@modules/sources";
import type { EmbeddingProvider } from "@platform/ai/embeddings";
import type { LlmProvider, LlmUsage } from "@platform/ai/llm";
import type { RerankProvider } from "@platform/ai/rerank";
import type { Db } from "@platform/db/client";
import {
  ConversationNotFoundError,
  finishMessage,
  recentHistory,
  startExchange,
} from "../conversations/conversations";
import { answerHasSources } from "../domain/citations";
import { ANSWER_PROMPT, answerUserMessage, REWRITE_PROMPT } from "../domain/prompts";
import type { MessageTimings, SearchRequest } from "../infra/schema";
import { buildSearchRequest } from "./rewrite";

export interface ChatDeps {
  db: Db;
  embedder: EmbeddingProvider;
  reranker: RerankProvider;
  rewriter: LlmProvider;
  answerer: LlmProvider;
  onWarning?: (message: string, error: unknown) => void;
}

export const CHAT_SETTINGS = {
  /** Messaggi di storico (domande + risposte) dati a riscrittura e risposta. */
  historyMessages: 6,
  /** Oltre questo tempo la riscrittura si abbandona e si cerca con il ripiego. */
  rewriteTimeoutMs: 2_500,
  /** Comprende i token di ragionamento, che si consumano prima del testo. */
  answerMaxTokens: 4_000,
  /** Ragionamento breve: elenchi più completi, in cambio di qualche secondo prima del testo. */
  answerReasoning: "low",
  answerTemperature: 0.2,
} as const;

export interface ChatSource {
  marker: number;
  restaurantName: string;
  /** La sede dell'estratto; null se vale per tutto il ristorante. */
  locationName: string | null;
  url: string;
  heading: string | null;
}

/** Gli eventi che arrivano al client, nell'ordine. */
export type ChatEvent =
  | { type: "start"; userMessageId: string; messageId: string }
  | { type: "sources"; searchRequest: SearchRequest; sources: ChatSource[] }
  | { type: "delta"; text: string }
  | {
      type: "done";
      status: "completed" | "interrupted" | "failed";
      citations: ChatSource[];
      timings: MessageTimings;
      error?: string;
    };

export { ConversationNotFoundError };

/**
 * Una domanda in una conversazione, dall'inizio alla fine:
 * salva la domanda → riscrive → cerca → risponde in streaming → salva risposta e citazioni.
 * `emit` riceve gli eventi per il client. Se `signal` si annulla (client disconnesso) la
 * generazione si ferma e si salva il testo prodotto fin lì come `interrupted`.
 * Lancia ConversationNotFoundError prima di emettere qualunque evento.
 */
export async function answerQuestion(
  deps: ChatDeps,
  input: { conversationId: string; userId: string | null; question: string; signal: AbortSignal },
  emit: (event: ChatEvent) => void,
): Promise<void> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const history = await recentHistory(deps.db, input.conversationId, CHAT_SETTINGS.historyMessages);
  const exchange = await startExchange(deps.db, input);
  emit({
    type: "start",
    userMessageId: exchange.userMessageId,
    messageId: exchange.assistantMessageId,
  });

  const timings: MessageTimings = {};
  const models = {
    rewrite: deps.rewriter.model,
    answer: deps.answerer.model,
    rerank: deps.reranker.model,
    embedding: deps.embedder.model,
  };
  const usage: { rewrite?: LlmUsage; answer?: LlmUsage } = {};
  let searchRequest: SearchRequest | undefined;
  let hits: SearchHit[] = [];
  let text = "";

  const sourcesOf = (list: readonly SearchHit[]): ChatSource[] =>
    list.map((hit, i) => ({
      marker: i + 1,
      restaurantName: hit.restaurantName,
      locationName: hit.locationName,
      url: hit.url,
      heading: hit.heading,
    }));

  const finish = async (status: "completed" | "interrupted" | "failed", error?: unknown) => {
    timings.totalMs = elapsed();
    // Le fonti della risposta sono gli estratti dati al modello, nell'ordine del ranking.
    const used = answerHasSources(text) ? hits : [];
    const errorText = error === undefined ? undefined : String((error as Error)?.message ?? error);
    await finishMessage(deps.db, exchange.assistantMessageId, {
      status,
      content: text,
      ...(errorText ? { error: errorText } : {}),
      ...(searchRequest ? { searchRequest } : {}),
      prompt: { id: ANSWER_PROMPT.id, version: ANSWER_PROMPT.version },
      models,
      usage,
      timings,
      citations: used.map((hit, i) => ({
        marker: i + 1,
        chunkId: hit.id,
        url: hit.url,
        heading: hit.heading,
        score: hit.rerankScore,
      })),
    });
    emit({
      type: "done",
      status,
      citations: sourcesOf(used),
      timings,
      ...(errorText && status === "failed" ? { error: "risposta non riuscita" } : {}),
    });
  };

  try {
    const rewriteStart = performance.now();
    const rewrite = await buildSearchRequest(deps.rewriter, {
      history,
      question: input.question,
      timeoutMs: CHAT_SETTINGS.rewriteTimeoutMs,
      signal: input.signal,
    });
    if (rewrite.request.source !== "original") {
      timings.rewriteMs = Math.round(performance.now() - rewriteStart);
    }
    if (rewrite.error)
      deps.onWarning?.(
        `riscrittura (${REWRITE_PROMPT.id}) non riuscita, uso il ripiego`,
        rewrite.error,
      );
    if (rewrite.usage) usage.rewrite = rewrite.usage;
    searchRequest = rewrite.request;

    // La domanda nomina una città o una sede nota? Allora si cerca solo lì.
    const namedText = [searchRequest.query, ...searchRequest.properNouns].join(" ");
    // Nel ripiego la query contiene anche la domanda precedente: se l'ultima nomina un luogo
    // ("e a Chieti?" dopo "dove mangio a Pescara?") vale solo quello.
    const placesText =
      searchRequest.source === "fallback" ? [input.question, namedText] : [namedText];
    // Non nomina un ristorante? Allora pochi estratti per ognuno, così ne entrano di più.
    const {
      locations: places,
      searchIn,
      byCuisine,
      maxPerSource,
      cards,
      placeNames,
    } = await questionScope(deps.db, searchRequest.query, placesText);
    if (maxPerSource) searchRequest = { ...searchRequest, maxPerRestaurant: maxPerSource };
    if (places.length > 0) {
      searchRequest = {
        ...searchRequest,
        locations: places.map((p) => `${p.restaurantName} · ${p.name}`),
      };
    }
    const denseQuery = withoutPlaces(searchRequest.query, placeNames);
    const sparseQuery = withoutPlaces(
      [searchRequest.query, ...searchRequest.keywords, ...searchRequest.properNouns].join(" "),
      placeNames,
    );
    const result = await search(
      { db: deps.db, embedder: deps.embedder, reranker: deps.reranker, onWarning: deps.onWarning },
      searchRequest.query,
      {
        sparseQuery,
        denseQuery,
        maxPerSource,
        ...(searchIn.length > 0 ? { locationIds: searchIn } : {}),
      },
    );
    hits = result.hits;
    Object.assign(timings, result.timings);
    emit({
      type: "sources",
      searchRequest,
      sources: sourcesOf(hits),
    });

    const now = new Date();
    const stream = deps.answerer.stream({
      system: ANSWER_PROMPT.system,
      messages: [
        ...history,
        {
          role: "user",
          content: answerUserMessage(
            input.question,
            hits.map((hit) => ({
              restaurantName: hit.restaurantName,
              locationName: hit.locationName,
              contextHeader: hit.contextHeader,
              content: hit.content,
            })),
            cards,
            now,
            // Nel ripiego la query porta anche la domanda precedente: prima vale l'ultima.
            askedTime(input.question, now) ?? askedTime(searchRequest.query, now),
            byCuisine,
            searchRequest.source === "rewrite" ? searchRequest.query : undefined,
          ),
        },
      ],
      maxTokens: CHAT_SETTINGS.answerMaxTokens,
      temperature: CHAT_SETTINGS.answerTemperature,
      reasoning: CHAT_SETTINGS.answerReasoning,
      signal: input.signal,
    });
    for await (const event of stream) {
      if (event.type === "text") {
        if (timings.firstTokenMs === undefined) timings.firstTokenMs = elapsed();
        text += event.text;
        emit({ type: "delta", text: event.text });
      } else if (event.usage) {
        usage.answer = event.usage;
      }
    }
    // Un modello che finisce senza scrivere niente (es. token esauriti) non ha risposto.
    if (!text.trim()) throw new Error("il modello non ha prodotto testo");
    await finish("completed");
  } catch (error) {
    if (input.signal.aborted) {
      await finish("interrupted");
      return;
    }
    deps.onWarning?.("risposta della chat non riuscita", error);
    await finish("failed", error);
  }
}
