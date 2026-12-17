import { describe, expect, test } from "bun:test";
import { createOpenRouterRerank } from "@platform/ai/rerank";

function fakeFetch(response: () => Response) {
  const bodies: Record<string, unknown>[] = [];
  const fn = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return response();
  }) as unknown as typeof fetch;
  return { fn, bodies };
}

const options = (fn: typeof fetch) => ({
  apiKey: "chiave-di-prova",
  baseUrl: "https://router.test/v1",
  model: "cohere/rerank-5-pro",
  fetch: fn,
});

describe("rerank via OpenRouter", () => {
  test("manda domanda e testi, restituisce le posizioni dal più pertinente", async () => {
    const { fn, bodies } = fakeFetch(() =>
      Response.json({
        results: [
          { index: 0, relevance_score: 0.1 },
          { index: 2, relevance_score: 0.9 },
        ],
      }),
    );
    const result = await createOpenRouterRerank(options(fn)).rerank("vini?", ["a", "b", "c"], 2);
    expect(result).toEqual([
      { index: 2, score: 0.9 },
      { index: 0, score: 0.1 },
    ]);
    expect(bodies[0]).toMatchObject({
      model: "cohere/rerank-5-pro",
      query: "vini?",
      documents: ["a", "b", "c"],
      top_n: 2,
      provider: { data_collection: "deny", allow_fallbacks: false },
    });
  });

  test("scarta posizioni fuori dall'elenco e non chiama il servizio senza testi", async () => {
    const { fn, bodies } = fakeFetch(() =>
      Response.json({ results: [{ index: 7, relevance_score: 1 }] }),
    );
    const reranker = createOpenRouterRerank(options(fn));
    expect(await reranker.rerank("q", ["a"], 5)).toEqual([]);
    expect(bodies[0]?.top_n).toBe(1);
    expect(await reranker.rerank("q", [], 5)).toEqual([]);
    expect(bodies).toHaveLength(1);
  });

  test("un errore HTTP fa fallire", async () => {
    const { fn } = fakeFetch(() => new Response("no", { status: 502 }));
    await expect(createOpenRouterRerank(options(fn)).rerank("q", ["a"], 1)).rejects.toThrow(
      "HTTP 502",
    );
  });
});
