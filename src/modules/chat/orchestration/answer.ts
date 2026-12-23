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
  /** History messages (questions + answers) given to the rewriting and answering steps. */
  historyMessages: 6,
  /** Past this time the rewrite is abandoned and the search uses the fallback. */
  rewriteTimeoutMs: 2_500,
  /** Includes the reasoning tokens, which are spent before the text. */
  answerMaxTokens: 4_000,
  /** Brief reasoning: more complete lists, in exchange for a few seconds before the text. */
  answerReasoning: "low",
  answerTemperature: 0.2,
} as const;

export interface ChatSource {
  marker: number;
  restaurantName: string;
  /** The excerpt's location; null if it applies to the whole restaurant. */
  locationName: string | null;
  url: string;
  heading: string | null;
}

/** The events sent to the client, in order. */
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
 * One question in a conversation, from start to finish: save the question → rewrite → search →
 * stream the answer → save the answer and its citations.
 * `emit` receives the events for the client. If `signal` aborts (client disconnected), generation
 * stops and the text produced so far is saved as `interrupted`; the same if the model stops before
 * the end (out of tokens).
 * Throws ConversationNotFoundError before emitting any event.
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
    // The answer's sources are the excerpts given to the model, in ranking order.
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

    // Does the question name a known city or location? Then only search there.
    const namedText = [searchRequest.query, ...searchRequest.properNouns].join(" ");
    // In the fallback the query also contains the previous question: if the latest one names a
    // place ("e a Chieti?" after "dove mangio a Pescara?"), only that place counts.
    const placesText =
      searchRequest.source === "fallback" ? [input.question, namedText] : [namedText];
    // No restaurant named? Then take few excerpts from each, so more restaurants fit.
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
            // In the fallback the query also carries the previous question: the latest one takes
            // priority.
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
    let finishReason: string | null = null;
    for await (const event of stream) {
      if (event.type === "text") {
        if (timings.firstTokenMs === undefined) timings.firstTokenMs = elapsed();
        text += event.text;
        emit({ type: "delta", text: event.text });
      } else {
        finishReason = event.finishReason;
        if (event.usage) usage.answer = event.usage;
      }
    }
    // A model that finishes without writing anything (e.g. it ran out of tokens) has not answered.
    if (!text.trim()) throw new Error("il modello non ha prodotto testo");
    // Out of tokens, or a stream cut short: half a list must not look like a whole one.
    if (finishReason !== "stop") {
      const error = new Error(`risposta troncata (${finishReason ?? "flusso chiuso in anticipo"})`);
      deps.onWarning?.("risposta della chat incompleta", error);
      await finish("interrupted", error);
      return;
    }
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
