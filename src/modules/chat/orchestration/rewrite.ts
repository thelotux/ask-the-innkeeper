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
 * The search request for the latest question.
 * - First message: the question as it is, without calling the model.
 * - Rewrite over budget or failed: the question plus the user's previous question, so a follow-up
 *   ("e quanto costa?") keeps its subject.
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
