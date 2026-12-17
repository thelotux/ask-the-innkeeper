/**
 * Prova la ricerca da riga di comando e mostra da dove arriva ogni risultato.
 *
 * Uso: bun run search "che vini avete?" [--strategy dense|sparse|hybrid|hybrid-rerank] [--top 10]
 */
import { SEARCH_DEFAULTS, type SearchHit, type SearchStrategy, search } from "@modules/retrieval";
import { createOpenRouterEmbeddings, loadAiEnv } from "@platform/ai/embeddings";
import { createOpenRouterRerank } from "@platform/ai/rerank";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";

const STRATEGIES: SearchStrategy[] = ["dense", "sparse", "hybrid", "hybrid-rerank"];
const args = process.argv.slice(2);
const flag = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args.splice(index, 2)[1];
};
const strategy = (flag("strategy") ?? "hybrid-rerank") as SearchStrategy;
const topK = Number(flag("top") ?? 10);
const query = args.join(" ").trim();
if (!query || !STRATEGIES.includes(strategy) || !Number.isInteger(topK) || topK < 1) {
  console.error(`Uso: bun run search "domanda" [--strategy ${STRATEGIES.join("|")}] [--top 10]`);
  process.exit(1);
}

const ai = loadAiEnv();
const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: 1 });
const common = { apiKey: ai.OPENROUTER_API_KEY, baseUrl: ai.OPENROUTER_BASE_URL };
try {
  const result = await search(
    {
      db: database.db,
      embedder: createOpenRouterEmbeddings({
        ...common,
        model: ai.EMBEDDING_MODEL,
        dimension: ai.EMBEDDING_DIMENSION,
      }),
      reranker: createOpenRouterRerank({ ...common, model: ai.RERANK_MODEL }),
      onWarning: (message, error) => console.warn(`attenzione: ${message}`, error),
    },
    query,
    { strategy, topK },
  );

  const { embedMs, dbMs, rerankMs } = result.timings;
  console.log(
    `\n"${query}" · ${strategy} · embedding ${embedMs} ms · db ${dbMs} ms · rerank ${rerankMs} ms`,
  );
  if (strategy === "hybrid-rerank" && !result.reranked) {
    console.log("rerank non riuscito: si usa l'ordine della fusione, senza taglio");
  }

  const print = (hit: SearchHit, label: string) => {
    const origin = [
      hit.denseRank ? `vettori #${hit.denseRank}` : null,
      hit.sparseRank ? `testo #${hit.sparseRank}` : null,
      hit.rerankScore !== null ? `rerank ${hit.rerankScore.toFixed(3)}` : null,
    ].filter(Boolean);
    console.log(`${label.padStart(3)} ${hit.contextHeader}`);
    console.log(`    ${origin.join(" · ")} · ${new URL(hit.url).pathname}`);
  };

  const best = result.hits[0]?.rerankScore ?? result.discarded[0]?.rerankScore;
  const rule =
    result.reranked && best !== null && best !== undefined
      ? best < SEARCH_DEFAULTS.minScore
        ? ` (il migliore ha ${best.toFixed(3)}, sotto il minimo ${SEARCH_DEFAULTS.minScore}: il sito non sembra avere la risposta)`
        : ` (punteggio ≥ ${(best * SEARCH_DEFAULTS.relativeCutoff).toFixed(3)}, metà del migliore)`
      : "";
  console.log(`\nAll'LLM: ${result.hits.length} chunk${rule}\n`);
  result.hits.forEach((hit, i) => {
    print(hit, `${i + 1}.`);
    console.log(`    ${hit.content.replace(/\s+/g, " ").slice(0, 300)}\n`);
  });

  if (result.discarded.length > 0) {
    console.log(`Scartati: ${result.discarded.length}\n`);
    for (const hit of result.discarded) print(hit, "–");
  }
} finally {
  await database.close();
}
