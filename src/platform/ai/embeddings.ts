import { z } from "zod";

/** Computes the embeddings. Ingestion and retrieval depend only on this interface. */
export interface EmbeddingProvider {
  /** Who serves the model, e.g. "openrouter". */
  readonly provider: string;
  /** The model, e.g. "openai/text-embedding-3-small". */
  readonly model: string;
  readonly dimension: number;
  /** Vectors of the texts to index, in the same order. */
  embedDocuments(texts: readonly string[]): Promise<number[][]>;
  /** Vector of a user's question. */
  embedQuery(text: string): Promise<number[]>;
}

const aiEnvSchema = z.object({
  OPENROUTER_API_KEY: z.string().min(1, "obbligatoria per gli embedding"),
  OPENROUTER_BASE_URL: z.url().default("https://openrouter.ai/api/v1"),
  EMBEDDING_MODEL: z.string().min(1).default("openai/text-embedding-3-small"),
  EMBEDDING_DIMENSION: z.coerce.number().int().positive().default(1536),
  RERANK_MODEL: z.string().min(1).default("cohere/rerank-5-pro"),
  /** Model that rewrites the question into a search request (M5). */
  REWRITE_MODEL: z.string().min(1).default("anthropic/claude-haiku-5.5"),
  /** Model that answers in the chat (M5). */
  ANSWER_MODEL: z.string().min(1).default("anthropic/claude-haiku-5.5"),
  /** Model that transcribes PDFs (menus) to Markdown during ingestion. */
  PDF_MODEL: z.string().min(1).default("anthropic/claude-haiku-5.5"),
  /** Model that extracts a restaurant's locations from the site's text. */
  LOCATION_MODEL: z.string().min(1).default("anthropic/claude-haiku-5.5"),
  /** Model that judges the answers in `eval:chat`: more capable than the answering one. */
  JUDGE_MODEL: z.string().min(1).default("anthropic/claude-sonnet-5.6"),
});

export type AiEnv = z.infer<typeof aiEnvSchema>;

/** Model configuration; read only by whoever uses it (worker, API, scripts). */
export function loadAiEnv(source: Record<string, string | undefined> = process.env): AiEnv {
  const parsed = aiEnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Configurazione AI non valida:\n${issues.join("\n")}`);
  }
  return parsed.data;
}

const responseSchema = z.object({
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()) })),
});

/** Texts per request: enough for a whole page, small enough to stay within the limits. */
const BATCH_SIZE = 64;

export interface OpenRouterEmbeddingsOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  dimension: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Embeddings through OpenRouter (OpenAI-compatible API).
 * - `data_collection: "deny"`: only providers that don't retain data or train models on it.
 * - No fallback to other providers: vectors from different providers may not be comparable with the
 *   ones already saved.
 * - text-embedding-3-small doesn't distinguish questions from documents: same computation for both.
 * Errors are rethrown: the job (BullMQ) handles retries.
 */
export function createOpenRouterEmbeddings(
  options: OpenRouterEmbeddingsOptions,
): EmbeddingProvider {
  const doFetch = options.fetch ?? fetch;

  async function embed(texts: readonly string[]): Promise<number[][]> {
    const response = await doFetch(`${options.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: options.model,
        input: texts,
        encoding_format: "float",
        provider: { data_collection: "deny", allow_fallbacks: false },
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new Error(`Embedding fallito (HTTP ${response.status}): ${detail}`);
    }
    const parsed = responseSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error("Risposta degli embedding in un formato inatteso");
    const vectors = [...parsed.data.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
    if (vectors.length !== texts.length) {
      throw new Error(`Embedding: attesi ${texts.length} vettori, ricevuti ${vectors.length}`);
    }
    for (const vector of vectors) {
      if (vector.length !== options.dimension) {
        throw new Error(
          `Embedding: vettore da ${vector.length} dimensioni, attese ${options.dimension}`,
        );
      }
    }
    return vectors;
  }

  return {
    provider: "openrouter",
    model: options.model,
    dimension: options.dimension,
    async embedDocuments(texts) {
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH_SIZE) {
        vectors.push(...(await embed(texts.slice(i, i + BATCH_SIZE))));
      }
      return vectors;
    },
    async embedQuery(text) {
      const [vector] = await embed([text]);
      if (!vector) throw new Error("Embedding della domanda mancante");
      return vector;
    },
  };
}
