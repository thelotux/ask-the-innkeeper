import { z } from "zod";

/** Rimette in ordine dei testi per pertinenza rispetto a una domanda. */
export interface RerankProvider {
  readonly model: string;
  /**
   * Restituisce le posizioni (in `documents`) dei `topN` più pertinenti, dal più pertinente,
   * con un punteggio tra 0 e 1.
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
  /** Il rerank sta nel percorso della chat (3 s al primo token): meglio rinunciarci che aspettare. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Rerank via OpenRouter (`POST /rerank`), con le stesse regole sui fornitori degli embedding. */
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
