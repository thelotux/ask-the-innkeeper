/**
 * Evaluates retrieval: runs a set of questions with known answers and compares the search
 * strategies. Uses the database and the keys in `.env` (real calls to OpenRouter).
 *
 * Usage: bun run eval:retrieval [set file] [--details]
 *
 * Metrics are computed on what would reach the LLM (for hybrid-rerank, after the cutoff).
 * Per strategy, on the questions that have an answer:
 * - @1, @3, @10: the share of questions with a correct result in the top 1, 3, 10;
 * - MRR: mean of 1 / position of the first correct result (0 if missing); rewards ranking it high;
 * - chunks to the LLM: how many get through on average.
 * On the questions with no answer (empty `expected`): how many send no chunk to the LLM.
 * With --details: positions question by question and the best score after reranking.
 */
import { type SearchHit, type SearchStrategy, search } from "@modules/retrieval";
import { createOpenRouterEmbeddings, loadAiEnv } from "@platform/ai/embeddings";
import { createOpenRouterRerank } from "@platform/ai/rerank";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { sql } from "drizzle-orm";
import { z } from "zod";

const evalSetSchema = z.object({
  description: z.string().optional(),
  /** The site the questions are about. They don't name it, so the search is limited to it. */
  rootUrl: z.url(),
  questions: z.array(
    z.object({
      question: z.string().min(1),
      expected: z.array(
        z.object({
          path: z.string(),
          heading: z.string().optional(),
          content: z.string().optional(),
        }),
      ),
    }),
  ),
});
type Expected = z.infer<typeof evalSetSchema>["questions"][number]["expected"][number];

const STRATEGIES: SearchStrategy[] = ["dense", "sparse", "hybrid", "hybrid-rerank"];
const args = process.argv.slice(2);
const details = args.includes("--details");
/** The local set (git-ignored) if there is one, otherwise the example. */
const defaultFile = (await Bun.file("eval/retrieval/questions.local.json").exists())
  ? "eval/retrieval/questions.local.json"
  : "eval/retrieval/example.json";
const file = args.find((a) => !a.startsWith("--")) ?? defaultFile;

const evalSet = evalSetSchema.parse(JSON.parse(await Bun.file(file).text()));

const matches = (hit: SearchHit, expected: Expected) =>
  new URL(hit.url).pathname === expected.path &&
  (!expected.heading || (hit.heading ?? "").includes(expected.heading)) &&
  (!expected.content || hit.content.includes(expected.content));

const ai = loadAiEnv();
const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: 1 });
const common = { apiKey: ai.OPENROUTER_API_KEY, baseUrl: ai.OPENROUTER_BASE_URL };
const deps = {
  db: database.db,
  embedder: createOpenRouterEmbeddings({
    ...common,
    model: ai.EMBEDDING_MODEL,
    dimension: ai.EMBEDDING_DIMENSION,
  }),
  reranker: createOpenRouterRerank({ ...common, model: ai.RERANK_MODEL }),
  onWarning: (message: string, error: unknown) => console.warn(`attenzione: ${message}`, error),
};

interface Row {
  strategy: SearchStrategy;
  /** For each question with an answer: position of the first correct result, or null. */
  ranks: (number | null)[];
  /** For each question: how many chunks would reach the LLM. */
  sent: number[];
  /** For each question: best score after reranking (null without reranking). */
  bestScore: (number | null)[];
  totalMs: number[];
}

const answerable = evalSet.questions.filter((q) => q.expected.length > 0);
const unanswerable = evalSet.questions.filter((q) => q.expected.length === 0);

try {
  const [site] = await database.db.execute<{ id: string }>(
    sql`select id from sources where root_url = ${evalSet.rootUrl}`,
  );
  if (!site) throw new Error(`Il sito ${evalSet.rootUrl} non è nel database`);
  const rows: Row[] = [];
  for (const strategy of STRATEGIES) {
    const row: Row = { strategy, ranks: [], sent: [], bestScore: [], totalMs: [] };
    for (const item of evalSet.questions) {
      const start = performance.now();
      const result = await search(deps, item.question, {
        strategy,
        topK: 10,
        sourceIds: [site.id],
      });
      row.totalMs.push(performance.now() - start);
      row.sent.push(result.hits.length);
      row.bestScore.push(
        result.reranked ? ((result.hits[0] ?? result.discarded[0])?.rerankScore ?? null) : null,
      );
      if (item.expected.length === 0) continue;
      const index = result.hits.findIndex((hit) => item.expected.some((e) => matches(hit, e)));
      row.ranks.push(index === -1 ? null : index + 1);
    }
    rows.push(row);
  }

  const pct = (ranks: (number | null)[], k: number) =>
    `${Math.round((100 * ranks.filter((r) => r !== null && r <= k).length) / ranks.length)}%`;
  const mrr = (ranks: (number | null)[]) =>
    (ranks.reduce<number>((sum, r) => sum + (r ? 1 / r : 0), 0) / ranks.length).toFixed(2);
  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0);
  };

  const average = (values: number[]) =>
    (values.reduce((sum, v) => sum + v, 0) / Math.max(values.length, 1)).toFixed(1);
  const isAnswerable = evalSet.questions.map((q) => q.expected.length > 0);

  console.log(
    `\n${file}: ${answerable.length} domande con risposta, ${unanswerable.length} senza · rerank ${ai.RERANK_MODEL}\n`,
  );
  console.table(
    rows.map((r) => ({
      strategia: r.strategy,
      "@1": pct(r.ranks, 1),
      "@3": pct(r.ranks, 3),
      "@10": pct(r.ranks, 10),
      MRR: mrr(r.ranks),
      "chunk all'LLM": average(r.sent.filter((_, i) => isAnswerable[i])),
      "senza risposta: 0 chunk": `${r.sent.filter((n, i) => !isAnswerable[i] && n === 0).length}/${unanswerable.length}`,
      "ms (mediana)": median(r.totalMs),
    })),
  );

  if (details) {
    console.log("\nPosizione del primo risultato giusto (– = non tra i primi 10):\n");
    const reranked = rows.find((r) => r.strategy === "hybrid-rerank");
    let answerIndex = 0;
    console.table(
      evalSet.questions.map((q, i) => {
        const a = q.expected.length > 0 ? answerIndex++ : null;
        return Object.fromEntries([
          ["domanda", q.question],
          ...rows.map((r) => [r.strategy, a === null ? "(nessuna)" : (r.ranks[a] ?? "–")]),
          ["chunk all'LLM", reranked?.sent[i] ?? "–"],
          ["migliore", reranked?.bestScore[i]?.toFixed(3) ?? "–"],
        ]);
      }),
    );
  }
} finally {
  await database.close();
}
