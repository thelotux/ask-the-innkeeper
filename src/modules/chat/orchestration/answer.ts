import { type SearchHit, search } from "@modules/retrieval";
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
import { citedMarkers } from "../domain/citations";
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
  answerMaxTokens: 1_000,
  answerTemperature: 0.2,
} as const;

export interface ChatSource {
  marker: number;
  restaurantName: string;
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

  const sourcesOf = (markers: number[]): ChatSource[] =>
    markers.flatMap((marker) => {
      const hit = hits[marker - 1];
      return hit
        ? [{ marker, restaurantName: hit.restaurantName, url: hit.url, heading: hit.heading }]
        : [];
    });

  const finish = async (status: "completed" | "interrupted" | "failed", error?: unknown) => {
    timings.totalMs = elapsed();
    const markers = citedMarkers(text, hits.length);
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
      citations: markers.flatMap((marker) => {
        const hit = hits[marker - 1];
        return hit
          ? [
              {
                marker,
                chunkId: hit.id,
                url: hit.url,
                heading: hit.heading,
                score: hit.rerankScore,
              },
            ]
          : [];
      }),
    });
    emit({
      type: "done",
      status,
      citations: sourcesOf(markers),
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

    const sparseQuery = [
      searchRequest.query,
      ...searchRequest.keywords,
      ...searchRequest.properNouns,
    ].join(" ");
    const result = await search(
      { db: deps.db, embedder: deps.embedder, reranker: deps.reranker, onWarning: deps.onWarning },
      searchRequest.query,
      { sparseQuery },
    );
    hits = result.hits;
    Object.assign(timings, result.timings);
    emit({
      type: "sources",
      searchRequest,
      sources: hits.map((hit, i) => ({
        marker: i + 1,
        restaurantName: hit.restaurantName,
        url: hit.url,
        heading: hit.heading,
      })),
    });

    const stream = deps.answerer.stream({
      system: ANSWER_PROMPT.system,
      messages: [
        ...history,
        {
          role: "user",
          content: answerUserMessage(
            input.question,
            hits.map((hit, i) => ({
              marker: i + 1,
              restaurantName: hit.restaurantName,
              url: hit.url,
              contextHeader: hit.contextHeader,
              content: hit.content,
            })),
          ),
        },
      ],
      maxTokens: CHAT_SETTINGS.answerMaxTokens,
      temperature: CHAT_SETTINGS.answerTemperature,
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
