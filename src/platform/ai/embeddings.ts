import { z } from "zod";

/** Chi calcola gli embedding. L'ingestion e il retrieval dipendono solo da questa interfaccia. */
export interface EmbeddingProvider {
  /** Chi serve il modello, es. "openrouter". */
  readonly provider: string;
  /** Il modello, es. "openai/text-embedding-3-small". */
  readonly model: string;
  readonly dimension: number;
  /** Vettori dei testi da indicizzare, nello stesso ordine. */
  embedDocuments(texts: readonly string[]): Promise<number[][]>;
  /** Vettore della domanda di un utente. */
  embedQuery(text: string): Promise<number[]>;
}

const aiEnvSchema = z.object({
  OPENROUTER_API_KEY: z.string().min(1, "obbligatoria per gli embedding"),
  OPENROUTER_BASE_URL: z.url().default("https://openrouter.ai/api/v1"),
  EMBEDDING_MODEL: z.string().min(1).default("openai/text-embedding-3-small"),
  EMBEDDING_DIMENSION: z.coerce.number().int().positive().default(1536),
  RERANK_MODEL: z.string().min(1).default("cohere/rerank-5-pro"),
  /** Modello che riscrive la domanda in una richiesta di ricerca (M5). */
  REWRITE_MODEL: z.string().min(1).default("anthropic/claude-haiku-5.5"),
  /** Modello che risponde in chat (M5). */
  ANSWER_MODEL: z.string().min(1).default("anthropic/claude-haiku-5.5"),
  /** Modello che trascrive i PDF (menu) in Markdown nell'ingestion. */
  PDF_MODEL: z.string().min(1).default("anthropic/claude-haiku-5.5"),
  /** Modello che ricava le sedi di un ristorante dal testo del sito. */
  LOCATION_MODEL: z.string().min(1).default("anthropic/claude-haiku-5.5"),
  /** Modello che giudica le risposte in `eval:chat`: più capace di quello che risponde. */
  JUDGE_MODEL: z.string().min(1).default("anthropic/claude-sonnet-5.6"),
});

export type AiEnv = z.infer<typeof aiEnvSchema>;

/** Configurazione di embedding e rerank; letta solo da chi li usa (worker, API, script). */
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

/** Testi per richiesta: abbastanza per una pagina intera, piccolo per non superare i limiti. */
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
 * Embedding via OpenRouter (API compatibile con OpenAI).
 * - `data_collection: "deny"`: solo fornitori che non conservano i dati né ci addestrano modelli.
 * - Niente fallback su altri fornitori: vettori di fornitori diversi potrebbero non essere
 *   confrontabili con quelli già salvati.
 * - text-embedding-3-small non distingue domanda e documento: lo stesso calcolo per entrambi.
 * Gli errori si rilanciano: i ritentativi li gestisce il job (BullMQ).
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
