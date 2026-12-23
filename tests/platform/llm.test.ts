import { describe, expect, test } from "bun:test";
import { createOpenRouterLlm, type LlmStreamEvent, sseData } from "@platform/ai/llm";
import { z } from "zod";

const sse = (lines: string[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        const text = lines.join("\n");
        // In irregular pieces, as they arrive from the network.
        for (let i = 0; i < text.length; i += 7) {
          controller.enqueue(new TextEncoder().encode(text.slice(i, i + 7)));
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

const chunk = (content: string, extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }], ...extra })}\n`;

function llmWith(response: () => Response) {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return response();
  }) as unknown as typeof fetch;
  const llm = createOpenRouterLlm({
    apiKey: "k",
    baseUrl: "https://router.test/v1",
    model: "anthropic/claude-haiku-5.5",
    fetch: fetchFn,
  });
  return { llm, bodies };
}

async function collect(events: AsyncIterable<LlmStreamEvent>) {
  const out: LlmStreamEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

describe("SSE", () => {
  test("restituisce i campi data e ignora commenti e righe vuote", async () => {
    const body = sse([
      ": OPENROUTER PROCESSING",
      "",
      "data: uno",
      "",
      "data:due",
      "data: [DONE]",
    ]).body;
    const out: string[] = [];
    if (body) for await (const d of sseData(body)) out.push(d);
    expect(out).toEqual(["uno", "due", "[DONE]"]);
  });
});

describe("LLM via OpenRouter", () => {
  test("streaming: testo a pezzi, poi fine con il consumo di token", async () => {
    const { llm, bodies } = llmWith(() =>
      sse([
        ": OPENROUTER PROCESSING\n",
        chunk("Ciao"),
        chunk(" a tutti"),
        `data: ${JSON.stringify({ choices: [{ delta: { content: "" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, cost: 0.001 } })}\n`,
        "data: [DONE]\n",
      ]),
    );
    const events = await collect(
      llm.stream({ system: "s", messages: [{ role: "user", content: "q" }], maxTokens: 50 }),
    );
    expect(events).toEqual([
      { type: "text", text: "Ciao" },
      { type: "text", text: " a tutti" },
      {
        type: "done",
        finishReason: "stop",
        usage: { promptTokens: 10, completionTokens: 3, cost: 0.001 },
      },
    ]);
    expect(bodies[0]).toMatchObject({
      model: "anthropic/claude-haiku-5.5",
      stream: true,
      max_tokens: 50,
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "q" },
      ],
      provider: { data_collection: "deny" },
    });
  });

  test("reasoning: false lo spegne, low lo tiene breve; senza, non si manda niente", async () => {
    const { llm, bodies } = llmWith(() => sse(["data: [DONE]\n"]));
    await collect(llm.stream({ system: "s", messages: [], maxTokens: 5, reasoning: false }));
    await collect(llm.stream({ system: "s", messages: [], maxTokens: 5 }));
    await collect(llm.stream({ system: "s", messages: [], maxTokens: 5, reasoning: "low" }));
    expect(bodies[0]).toMatchObject({ reasoning: { enabled: false } });
    expect(bodies[2]).toMatchObject({ reasoning: { enabled: true, effort: "low", exclude: true } });
    expect(bodies[1]).not.toHaveProperty("reasoning");
  });

  test("un errore a metà stream fa fallire", async () => {
    const { llm } = llmWith(() =>
      sse([
        chunk("Ci"),
        `data: ${JSON.stringify({ error: { code: 502, message: "provider giù" } })}\n`,
      ]),
    );
    await expect(collect(llm.stream({ system: "s", messages: [], maxTokens: 5 }))).rejects.toThrow(
      "provider giù",
    );
  });

  test("output strutturato: chiede lo schema e valida la risposta", async () => {
    const schema = z.object({ query: z.string() });
    const ok = llmWith(() =>
      Response.json({ choices: [{ message: { content: '{"query":"pizza"}' } }] }),
    );
    const result = await ok.llm.generateObject({
      system: "s",
      messages: [],
      maxTokens: 50,
      schema,
      schemaName: "search_request",
    });
    expect(result.value).toEqual({ query: "pizza" });
    expect(ok.bodies[0]).toMatchObject({
      response_format: {
        type: "json_schema",
        json_schema: { name: "search_request", strict: true },
      },
      provider: { require_parameters: true },
    });

    const bad = llmWith(() => Response.json({ choices: [{ message: { content: '{"q":1}' } }] }));
    await expect(
      bad.llm.generateObject({ system: "s", messages: [], maxTokens: 5, schema, schemaName: "x" }),
    ).rejects.toThrow("schema");
  });

  test("un errore HTTP fa fallire", async () => {
    const { llm } = llmWith(() => new Response("limite", { status: 429 }));
    await expect(collect(llm.stream({ system: "s", messages: [], maxTokens: 5 }))).rejects.toThrow(
      "HTTP 429",
    );
  });
});
