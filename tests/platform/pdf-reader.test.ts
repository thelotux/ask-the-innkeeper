import { describe, expect, test } from "bun:test";
import { createOpenRouterPdfReader } from "@platform/ai/pdf-reader";

function readerWith(response: () => Response) {
  const bodies: Record<string, unknown>[] = [];
  const reader = createOpenRouterPdfReader({
    apiKey: "k",
    baseUrl: "https://router.test/v1",
    model: "anthropic/claude-haiku-5.5",
    fetch: (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return response();
    }) as unknown as typeof fetch,
  });
  return { reader, bodies };
}

const request = {
  instructions: "Trascrivi",
  pdf: new TextEncoder().encode("%PDF-1.4"),
  filename: "menu.pdf",
  maxTokens: 1000,
};

describe("lettura di PDF via OpenRouter", () => {
  test("manda il PDF in base64 con il parser nativo e restituisce testo e consumo", async () => {
    const { reader, bodies } = readerWith(() =>
      Response.json({
        choices: [{ message: { content: "# Menu" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.001 },
      }),
    );
    expect(await reader.read(request)).toEqual({
      text: "# Menu",
      usage: { promptTokens: 100, completionTokens: 10, cost: 0.001 },
    });
    expect(bodies[0]).toMatchObject({
      model: "anthropic/claude-haiku-5.5",
      max_tokens: 1000,
      provider: { data_collection: "deny" },
      plugins: [{ id: "file-parser", pdf: { engine: "native" } }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Trascrivi" },
            {
              type: "file",
              file: { filename: "menu.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQ=" },
            },
          ],
        },
      ],
    });
  });

  test("una trascrizione troncata è un errore", async () => {
    const { reader } = readerWith(() =>
      Response.json({ choices: [{ message: { content: "# Me" }, finish_reason: "length" }] }),
    );
    await expect(reader.read(request)).rejects.toThrow("troncata");
  });

  test("un errore HTTP fa fallire", async () => {
    const { reader } = readerWith(() => new Response("troppo grande", { status: 413 }));
    await expect(reader.read(request)).rejects.toThrow("HTTP 413");
  });
});
