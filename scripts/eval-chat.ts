/**
 * Evaluates the chat answers: real questions, from rewriting to the answer, with code checks
 * (`checks.ts`) and a judge model (`judge.ts`). Uses the database and the keys in `.env` (real
 * calls to OpenRouter). The conversations it creates are deleted at the end.
 *
 * Usage: bun run eval:chat [--runs 3] [--only text] [--no-judge] [--out file.json]
 *
 * - --runs: how many times to repeat each case (answers vary from run to run);
 * - --only: only the cases with that text in their id or category;
 * - --no-judge: code checks only, faster and cheaper;
 * - --out: saves every answer with its outcome, for reading.
 */
import { answerQuestion, type ChatDeps, type ChatEvent, createConversation } from "@modules/chat";
import { conversations } from "@modules/chat/infra/schema";
import { createOpenRouterEmbeddings, loadAiEnv } from "@platform/ai/embeddings";
import { createOpenRouterLlm, type LlmProvider, type LlmRequest } from "@platform/ai/llm";
import { createOpenRouterRerank } from "@platform/ai/rerank";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { inArray } from "drizzle-orm";
import { type ChatCase, chatCasesSchema, checkAnswer } from "../src/apps/eval/checks";
import { type JudgeProblem, judgeAnswer } from "../src/apps/eval/judge";

/** The local set (git-ignored) if there is one, otherwise the example. */
const CASES_FILE = (await Bun.file("eval/chat/cases.local.json").exists())
  ? "eval/chat/cases.local.json"
  : "eval/chat/cases.json";
const CONCURRENCY = 8;

const args = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const runs = Number(option("--runs") ?? 3);
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs vuole un numero intero positivo");
const only = option("--only")?.toLowerCase();
const useJudge = !args.includes("--no-judge");
const outFile = option("--out");

const { cases } = chatCasesSchema.parse(JSON.parse(await Bun.file(CASES_FILE).text()));
const selected = cases.filter(
  (c) => !only || c.id.toLowerCase().includes(only) || c.category.includes(only),
);
if (selected.length === 0) throw new Error(`Nessun caso contiene "${only}"`);

const ai = loadAiEnv();
const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: CONCURRENCY });
const common = { apiKey: ai.OPENROUTER_API_KEY, baseUrl: ai.OPENROUTER_BASE_URL };
const answerer = createOpenRouterLlm({ ...common, model: ai.ANSWER_MODEL });
const judge = createOpenRouterLlm({ ...common, model: ai.JUDGE_MODEL });
const deps: Omit<ChatDeps, "answerer"> = {
  db: database.db,
  embedder: createOpenRouterEmbeddings({
    ...common,
    model: ai.EMBEDDING_MODEL,
    dimension: ai.EMBEDDING_DIMENSION,
  }),
  reranker: createOpenRouterRerank({ ...common, model: ai.RERANK_MODEL }),
  rewriter: createOpenRouterLlm({ ...common, model: ai.REWRITE_MODEL }),
  onWarning: (message, error) => console.warn(`attenzione: ${message}:`, String(error)),
};

interface Result {
  id: string;
  category: ChatCase["category"];
  run: number;
  answer: string;
  /** Errors found by the code checks. */
  failures: string[];
  /** Errors found by the judge; null if it did not judge. */
  problems: JudgeProblem[] | null;
  /** Judge reports discarded because they quote words that are not in the answer. */
  discarded: JudgeProblem[];
  firstTokenMs: number | null;
  /** The judge did not respond: the answer only counts for the code checks. */
  judgeError?: string;
}

const createdConversations: string[] = [];
let judgeCost = 0;

async function runCase(item: ChatCase, run: number): Promise<Result> {
  const { id: conversationId } = await createConversation(database.db);
  createdConversations.push(conversationId);
  // The judge needs the message given to the model: it holds the cards and the excerpts found.
  let lastRequest: LlmRequest | undefined;
  const recording: LlmProvider = {
    ...answerer,
    stream: (request) => {
      lastRequest = request;
      return answerer.stream(request);
    },
  };
  let answer = "";
  let done: Extract<ChatEvent, { type: "done" }> | undefined;
  for (const question of item.turns) {
    answer = "";
    await answerQuestion(
      { ...deps, answerer: recording },
      { conversationId, userId: null, question, signal: new AbortController().signal },
      (event) => {
        if (event.type === "delta") answer += event.text;
        if (event.type === "done") done = event;
      },
    );
    if (done?.status !== "completed") break;
  }
  const result: Result = {
    id: item.id,
    category: item.category,
    run,
    answer,
    failures: checkAnswer(answer, item),
    problems: null,
    discarded: [],
    firstTokenMs: done?.timings.firstTokenMs ?? null,
  };
  if (done?.status !== "completed") return { ...result, failures: ["la chat non ha risposto"] };
  if (!useJudge || !lastRequest) return result;
  try {
    const verdict = await judgeAnswer(judge, {
      history: lastRequest.messages.slice(0, -1),
      material: lastRequest.messages.at(-1)?.content ?? "",
      answer,
    });
    judgeCost += verdict.usage?.cost ?? 0;
    return { ...result, problems: verdict.problems, discarded: verdict.discarded };
  } catch (error) {
    return { ...result, judgeError: String(error) };
  }
}

const passes = (r: Result) => r.failures.length === 0 && (r.problems ?? []).length === 0;
const share = (list: readonly Result[], ok: (r: Result) => boolean) =>
  `${list.filter(ok).length}/${list.length}`;
const seconds = (ms: number | undefined) => (ms === undefined ? "–" : (ms / 1000).toFixed(1));
const quantile = (values: number[], q: number) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))];

try {
  const jobs = selected.flatMap((item) =>
    Array.from({ length: runs }, (_, i) => ({ item, run: i + 1 })),
  );
  const results: Result[] = [];
  const started = performance.now();
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        results.push(await runCase(job.item, job.run));
      }
    }),
  );

  const judged = useJudge ? ` · giudice ${ai.JUDGE_MODEL}` : " · senza giudice";
  console.log(`\n${selected.length} casi × ${runs} · risposte ${ai.ANSWER_MODEL}${judged}\n`);
  const row = (name: string, list: Result[]) => {
    const waits = list.flatMap((r) => (r.firstTokenMs === null ? [] : [r.firstTokenMs]));
    return {
      categoria: name,
      giuste: share(list, passes),
      "controlli ok": share(list, (r) => r.failures.length === 0),
      ...(useJudge
        ? {
            "giudice ok": share(
              list.filter((r) => r.problems !== null),
              (r) => r.problems?.length === 0,
            ),
          }
        : {}),
      "attesa (s, mediana)": seconds(quantile(waits, 0.5)),
      "attesa (s, p95)": seconds(quantile(waits, 0.95)),
    };
  };
  const categories = [...new Set(selected.map((c) => c.category))];
  console.table([
    ...categories.map((c) =>
      row(
        c,
        results.filter((r) => r.category === c),
      ),
    ),
    row("TOTALE", results),
  ]);

  for (const item of selected) {
    const failed = results.filter((r) => r.id === item.id && !passes(r));
    if (failed.length === 0) continue;
    console.log(`\n✗ ${item.id} (${failed.length}/${runs}): ${item.turns.join(" → ")}`);
    const reasons = failed.flatMap((r) => [
      ...r.failures,
      ...(r.problems ?? []).map((p) => `${p.type}: «${p.quote}» — ${p.reason}`),
    ]);
    for (const reason of new Set(reasons)) {
      const times = reasons.filter((other) => other === reason).length;
      console.log(`  - ${reason}${times > 1 ? ` (×${times})` : ""}`);
    }
  }
  const judgeErrors = results.filter((r) => r.judgeError);
  if (judgeErrors.length > 0) {
    console.log(
      `\nIl giudice non ha risposto ${judgeErrors.length} volte:`,
      judgeErrors[0]?.judgeError,
    );
  }
  const elapsed = Math.round((performance.now() - started) / 1000);
  console.log(`\n${elapsed} s${useJudge ? ` · costo del giudice ${judgeCost.toFixed(2)} $` : ""}`);
  if (outFile) await Bun.write(outFile, `${JSON.stringify(results, null, 2)}\n`);
} finally {
  if (createdConversations.length > 0) {
    await database.db.delete(conversations).where(inArray(conversations.id, createdConversations));
  }
  await database.close();
}
