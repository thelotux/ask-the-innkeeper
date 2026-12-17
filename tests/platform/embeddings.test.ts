import { describe, expect, test } from "bun:test";
import { createOpenRouterEmbeddings, loadAiEnv } from "@platform/ai/embeddings";

function fakeFetch(handler: (body: { input: string[] }) => Response) {
  const requests: { url: string; body: Record<string, unknown>; auth: string | null }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ url, body, auth: new Headers(init.headers).get("authorization") });
    return handler(body);
  }) as unknown as typeof fetch;
  return { fn, requests };
}

const vectors = (texts: string[], dim = 3) =>
  Response.json({
    data: texts.map((_, i) => ({ index: i, embedding: Array.from({ length: dim }, () => i) })),
  });

const options = (fetchFn: typeof fetch) => ({
  apiKey: "chiave-di-prova",
  baseUrl: "https://router.test/v1",
  model: "openai/text-embedding-3-small",
  dimension: 3,
  fetch: fetchFn,
});

describe("embedding via OpenRouter", () => {
  test("manda modello, testi e preferenze sul fornitore", async () => {
    const { fn, requests } = fakeFetch((b) => vectors(b.input));
    const result = await createOpenRouterEmbeddings(options(fn)).embedDocuments(["a", "b"]);

    expect(result).toEqual([
      [0, 0, 0],
      [1, 1, 1],
    ]);
    expect(requests[0]?.url).toBe("https://router.test/v1/embeddings");
    expect(requests[0]?.auth).toBe("Bearer chiave-di-prova");
    expect(requests[0]?.body).toMatchObject({
      model: "openai/text-embedding-3-small",
      input: ["a", "b"],
      provider: { data_collection: "deny", allow_fallbacks: false },
    });
  });

  test("rimette i vettori nell'ordine dei testi", async () => {
    const { fn } = fakeFetch(() =>
      Response.json({
        data: [
          { index: 1, embedding: [1, 1, 1] },
          { index: 0, embedding: [0, 0, 0] },
        ],
      }),
    );
    const result = await createOpenRouterEmbeddings(options(fn)).embedDocuments(["a", "b"]);
    expect(result[0]).toEqual([0, 0, 0]);
  });

  test("divide molti testi in più richieste", async () => {
    const { fn, requests } = fakeFetch((b) => vectors(b.input));
    const texts = Array.from({ length: 130 }, (_, i) => `t${i}`);
    const result = await createOpenRouterEmbeddings(options(fn)).embedDocuments(texts);
    expect(result).toHaveLength(130);
    expect(requests.map((r) => (r.body.input as string[]).length)).toEqual([64, 64, 2]);
  });

  test("un errore HTTP o una dimensione sbagliata fanno fallire", async () => {
    const http = fakeFetch(() => new Response("troppe richieste", { status: 429 }));
    await expect(createOpenRouterEmbeddings(options(http.fn)).embedQuery("x")).rejects.toThrow(
      "HTTP 429",
    );
    const wrong = fakeFetch((b) => vectors(b.input, 5));
    await expect(createOpenRouterEmbeddings(options(wrong.fn)).embedQuery("x")).rejects.toThrow(
      "5 dimensioni",
    );
  });
});

describe("configurazione AI", () => {
  test("la chiave è obbligatoria, il modello ha un default", () => {
    expect(() => loadAiEnv({})).toThrow("OPENROUTER_API_KEY");
    expect(loadAiEnv({ OPENROUTER_API_KEY: "k" })).toMatchObject({
      EMBEDDING_MODEL: "openai/text-embedding-3-small",
      EMBEDDING_DIMENSION: 1536,
    });
  });
});
