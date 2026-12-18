import type { LlmMessage, LlmProvider, LlmUsage } from "@platform/ai/llm";
import { z } from "zod";
import { REWRITE_PROMPT, rewriteUserMessage } from "../domain/prompts";
import type { SearchRequest } from "../infra/schema";

const searchRequestSchema = z.object({
  query: z.string().min(1).max(500),
  keywords: z.array(z.string().max(80)).max(10),
  properNouns: z.array(z.string().max(120)).max(10),
});

export interface RewriteResult {
  request: SearchRequest;
  usage?: LlmUsage;
  error?: unknown;
}

/**
 * La richiesta di ricerca per l'ultima domanda.
 * - Primo messaggio: la domanda così com'è, senza chiamare il modello.
 * - Riscrittura oltre il budget o fallita: la domanda più l'ultima domanda precedente
 *   dell'utente, così un follow-up ("e quanto costa?") porta con sé il soggetto.
 */
export async function buildSearchRequest(
  llm: LlmProvider,
  input: {
    history: readonly LlmMessage[];
    question: string;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<RewriteResult> {
  if (input.history.length === 0) {
    return {
      request: { query: input.question, keywords: [], properNouns: [], source: "original" },
    };
  }
  try {
    const signals = [AbortSignal.timeout(input.timeoutMs), input.signal].filter(
      (s): s is AbortSignal => s !== undefined,
    );
    const { value, usage } = await llm.generateObject({
      system: REWRITE_PROMPT.system,
      messages: [{ role: "user", content: rewriteUserMessage(input.history, input.question) }],
      maxTokens: 300,
      reasoning: false,
      schema: searchRequestSchema,
      schemaName: "search_request",
      signal: AbortSignal.any(signals),
    });
    return { request: { ...value, source: "rewrite" }, ...(usage ? { usage } : {}) };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    const lastUserQuestion = [...input.history].reverse().find((m) => m.role === "user");
    const query = lastUserQuestion
      ? `${input.question} (${lastUserQuestion.content.slice(0, 300)})`
      : input.question;
    return { request: { query, keywords: [], properNouns: [], source: "fallback" }, error };
  }
}
