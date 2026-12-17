import { describe, expect, test } from "bun:test";
import { buildSearchRequest } from "@modules/chat";
import type { LlmProvider } from "@platform/ai/llm";

const llm = (generate: LlmProvider["generateObject"]): LlmProvider => ({
  model: "finto",
  stream: async function* () {},
  generateObject: generate,
});

const history = [
  { role: "user" as const, content: "avete l'agnello alla pastora?" },
  { role: "assistant" as const, content: "Sì, 10 € [1]" },
];

describe("richiesta di ricerca", () => {
  test("al primo messaggio si cerca con la domanda così com'è, senza chiamare il modello", async () => {
    let called = false;
    const result = await buildSearchRequest(
      llm(async () => {
        called = true;
        throw new Error("non doveva");
      }),
      { history: [], question: "quali antipasti?", timeoutMs: 1000 },
    );
    expect(called).toBe(false);
    expect(result.request).toEqual({
      query: "quali antipasti?",
      keywords: [],
      properNouns: [],
      source: "original",
    });
  });

  test("nei follow-up usa la riscrittura del modello", async () => {
    const result = await buildSearchRequest(
      llm((async () => ({
        value: { query: "prezzo agnello alla pastora", keywords: ["prezzo"], properNouns: [] },
      })) as unknown as LlmProvider["generateObject"]),
      { history, question: "e quanto costa?", timeoutMs: 1000 },
    );
    expect(result.request).toMatchObject({
      query: "prezzo agnello alla pastora",
      source: "rewrite",
    });
  });

  test("se la riscrittura sfora il budget, ripiega sulla domanda più l'ultima dell'utente", async () => {
    const slow = llm(
      ({ signal }) =>
        new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
    );
    const start = performance.now();
    const result = await buildSearchRequest(slow, {
      history,
      question: "e quanto costa?",
      timeoutMs: 50,
    });
    expect(performance.now() - start).toBeLessThan(1000);
    expect(result.request).toMatchObject({
      query: "e quanto costa? (avete l'agnello alla pastora?)",
      source: "fallback",
    });
    expect(result.error).toBeDefined();
  });
});
