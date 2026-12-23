import { z } from "zod";

/** Reorders texts by relevance to a question. */
export interface RerankProvider {
  readonly model: string;
  /**
   * Returns the positions (in `documents`) of the `topN` most relevant ones, most relevant first,
   * with a score between 0 and 1.
   */
  rerank(
    query: string,
    documents: readonly string[],
    topN: number,
  ): Promise<{ index: number; score: number }[]>;
}

const responseSchema = z.object({
  results: z.array(z.object({ index: z.number().int(), relevance_score: z.number() })),
});

export interface OpenRouterRerankOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  /** Reranking is on the chat's path to the first token: better to skip it than to wait. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Reranking through OpenRouter (`POST /rerank`), with the same provider rules as embeddings. */
export function createOpenRouterRerank(options: OpenRouterRerankOptions): RerankProvider {
  const doFetch = options.fetch ?? fetch;
  return {
    model: options.model,
    async rerank(query, documents, topN) {
      if (documents.length === 0) return [];
      const response = await doFetch(`${options.baseUrl}/rerank`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: options.model,
          query,
          documents,
          top_n: Math.min(topN, documents.length),
          provider: { data_collection: "deny", allow_fallbacks: false },
        }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 2_000),
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new Error(`Rerank fallito (HTTP ${response.status}): ${detail}`);
      }
      const parsed = responseSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error("Risposta del rerank in un formato inatteso");
      const results = parsed.data.results
        .filter((r) => r.index >= 0 && r.index < documents.length)
        .map((r) => ({ index: r.index, score: r.relevance_score }));
      return results.sort((a, b) => b.score - a.score).slice(0, topN);
    },
  };
}
