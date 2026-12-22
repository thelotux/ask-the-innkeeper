import { z } from "zod";

export interface LlmMessage {
  role: "user" | "assistant";
  content: string;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  /** Costo riportato da OpenRouter, se presente. */
  cost?: number;
}

export type LlmStreamEvent =
  { type: "text"; text: string } | { type: "done"; finishReason: string | null; usage?: LlmUsage };

export interface LlmRequest {
  system: string;
  messages: readonly LlmMessage[];
  maxTokens: number;
  temperature?: number;
  /**
   * `false` spegne il ragionamento interno del modello. Haiku 5.5 via OpenRouter ragiona per
   * default: i token di ragionamento contano in `maxTokens` e ritardano il primo token.
   * `"low"` lo tiene breve; il testo del ragionamento non viene restituito.
   */
  reasoning?: false | "low";
  /** Interrompe la richiesta (client disconnesso, budget scaduto). */
  signal?: AbortSignal;
}

/** Un modello di linguaggio. La chat dipende solo da questa interfaccia. */
export interface LlmProvider {
  readonly model: string;
  /** Risposta in streaming, un pezzo di testo alla volta. */
  stream(request: LlmRequest): AsyncIterable<LlmStreamEvent>;
  /** Risposta in JSON conforme allo schema, già validata. */
  generateObject<T>(
    request: LlmRequest & { schema: z.ZodType<T>; schemaName: string },
  ): Promise<{ value: T; usage?: LlmUsage }>;
}

export class LlmError extends Error {}

const usageSchema = z
  .object({
    prompt_tokens: z.number(),
    completion_tokens: z.number(),
    cost: z.number().nullish(),
  })
  .transform(
    (u): LlmUsage => ({
      promptTokens: u.prompt_tokens,
      completionTokens: u.completion_tokens,
      ...(u.cost != null ? { cost: u.cost } : {}),
    }),
  );

const chunkSchema = z.object({
  error: z.object({ message: z.string() }).optional(),
  choices: z
    .array(
      z.object({
        delta: z.object({ content: z.string().nullish() }).optional(),
        finish_reason: z.string().nullish(),
      }),
    )
    .optional(),
  usage: usageSchema.nullish(),
});

const completionSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })).min(1),
  usage: usageSchema.nullish(),
});

const reasoningOf = (reasoning: false | "low") =>
  reasoning === false ? { enabled: false } : { enabled: true, effort: reasoning, exclude: true };

export interface OpenRouterLlmOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  fetch?: typeof fetch;
}

/**
 * Chat completions via OpenRouter, con le stesse regole sui fornitori di embedding e rerank:
 * solo chi non conserva i dati. Il fallback tra fornitori dello stesso modello qui è ammesso
 * (la risposta di un altro fornitore è equivalente, i vettori no).
 * Annullare `signal` chiude la connessione: per i modelli Anthropic OpenRouter smette di
 * generare e di far pagare.
 */
export function createOpenRouterLlm(options: OpenRouterLlmOptions): LlmProvider {
  const doFetch = options.fetch ?? fetch;

  const call = async (request: LlmRequest, extra: Record<string, unknown>) => {
    const response = await doFetch(`${options.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: options.model,
        max_tokens: request.maxTokens,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.reasoning === undefined ? {} : { reasoning: reasoningOf(request.reasoning) }),
        messages: [{ role: "system", content: request.system }, ...request.messages],
        provider: { data_collection: "deny" },
        ...extra,
      }),
      signal: request.signal,
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new LlmError(`LLM fallito (HTTP ${response.status}): ${detail}`);
    }
    return response;
  };

  return {
    model: options.model,

    async *stream(request) {
      const response = await call(request, { stream: true });
      if (!response.body) throw new LlmError("LLM: risposta in streaming senza corpo");
      let finishReason: string | null = null;
      let usage: LlmUsage | undefined;
      for await (const data of sseData(response.body)) {
        if (data === "[DONE]") break;
        const parsed = chunkSchema.safeParse(JSON.parse(data));
        if (!parsed.success) continue;
        const chunk = parsed.data;
        if (chunk.error) throw new LlmError(`LLM interrotto: ${chunk.error.message}`);
        const choice = chunk.choices?.[0];
        const text = choice?.delta?.content;
        if (text) yield { type: "text", text };
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (chunk.usage) usage = chunk.usage;
      }
      yield { type: "done", finishReason, ...(usage ? { usage } : {}) };
    },

    async generateObject({ schema, schemaName, ...request }) {
      const response = await call(request, {
        response_format: {
          type: "json_schema",
          json_schema: { name: schemaName, strict: true, schema: z.toJSONSchema(schema) },
        },
        provider: { data_collection: "deny", require_parameters: true },
      });
      const parsed = completionSchema.safeParse(await response.json());
      if (!parsed.success) throw new LlmError("LLM: risposta in un formato inatteso");
      const content = parsed.data.choices[0]?.message.content ?? "";
      let json: unknown;
      try {
        json = JSON.parse(content);
      } catch {
        throw new LlmError("LLM: l'output strutturato non è JSON");
      }
      const value = schema.safeParse(json);
      if (!value.success) throw new LlmError("LLM: l'output strutturato non rispetta lo schema");
      return { value: value.data, ...(parsed.data.usage ? { usage: parsed.data.usage } : {}) };
    },
  };
}

/** I campi `data:` di uno stream SSE; righe vuote e commenti (`: ...`) si ignorano. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line.startsWith("data:")) yield line.slice(5).trimStart();
      newline = buffer.indexOf("\n");
    }
  }
  const last = buffer.trim();
  if (last.startsWith("data:")) yield last.slice(5).trimStart();
}
