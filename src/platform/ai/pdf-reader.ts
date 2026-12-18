import { z } from "zod";
import type { LlmUsage } from "./llm";

export interface PdfReadRequest {
  /** Cosa fare del documento (es. trascriverlo in Markdown). */
  instructions: string;
  pdf: Uint8Array;
  filename: string;
  maxTokens: number;
  signal?: AbortSignal;
}

/** Un modello multimodale che legge un PDF com'è impaginato (testo, colonne, immagini). */
export interface PdfReader {
  readonly model: string;
  read(request: PdfReadRequest): Promise<{ text: string; usage?: LlmUsage }>;
}

export class PdfReaderError extends Error {}

const responseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullish() }),
        finish_reason: z.string().nullish(),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number(),
      completion_tokens: z.number(),
      cost: z.number().nullish(),
    })
    .nullish(),
});

export interface OpenRouterPdfReaderOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  /** Un menu di 12 pagine richiede ~25 s. Default 180 s. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Lettura di PDF via OpenRouter: il file va al modello così com'è (`file-parser` con motore
 * `native`), che vede le pagine come immagini e come testo. Solo fornitori che non conservano
 * i dati. Una risposta troncata (`finish_reason: length`) è un errore: un menu a metà
 * sembrerebbe completo.
 */
export function createOpenRouterPdfReader(options: OpenRouterPdfReaderOptions): PdfReader {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 180_000;
  return {
    model: options.model,
    async read(request) {
      const signals = [AbortSignal.timeout(timeoutMs), request.signal].filter(
        (s): s is AbortSignal => s !== undefined,
      );
      const response = await doFetch(`${options.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: options.model,
          max_tokens: request.maxTokens,
          provider: { data_collection: "deny" },
          plugins: [{ id: "file-parser", pdf: { engine: "native" } }],
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: request.instructions },
                {
                  type: "file",
                  file: {
                    filename: request.filename,
                    file_data: `data:application/pdf;base64,${Buffer.from(request.pdf).toString("base64")}`,
                  },
                },
              ],
            },
          ],
        }),
        signal: AbortSignal.any(signals),
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new PdfReaderError(`lettura PDF fallita (HTTP ${response.status}): ${detail}`);
      }
      const parsed = responseSchema.safeParse(await response.json());
      if (!parsed.success) throw new PdfReaderError("lettura PDF: risposta in un formato inatteso");
      const choice = parsed.data.choices[0];
      if (choice?.finish_reason === "length") {
        throw new PdfReaderError("lettura PDF troncata: il documento supera il limite di token");
      }
      const usage = parsed.data.usage;
      return {
        text: choice?.message.content ?? "",
        ...(usage
          ? {
              usage: {
                promptTokens: usage.prompt_tokens,
                completionTokens: usage.completion_tokens,
                ...(usage.cost != null ? { cost: usage.cost } : {}),
              },
            }
          : {}),
      };
    },
  };
}
