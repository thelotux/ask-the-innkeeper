/**
 * Reprocesses the active pages from the saved files, without downloading the sites again. Run it
 * when the cleaning or chunking rules change. With --dry-run it only shows what would change.
 * Afterwards it is worth extracting the locations again: `bun run extract-locations --all`.
 *
 * Usage: bun run reindex <site url> | --all [--dry-run] [--lines]
 */
import { listActiveVersions } from "@modules/documents";
import { reindexVersion } from "@modules/ingestion";
import { normalizeUrl } from "@modules/sources";
import { createOpenRouterEmbeddings, loadAiEnv } from "@platform/ai/embeddings";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { createSupabaseFileStorage, loadStorageEnv } from "@platform/storage/file-storage";
import { sql } from "drizzle-orm";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const showLines = args.includes("--lines");
const target = args.find((a) => a === "--all" || !a.startsWith("--"));
if (!target) {
  console.error("Uso: bun run reindex <url del sito> | --all [--dry-run] [--lines]");
  process.exit(1);
}

const PARALLEL_PAGES = 4;
const ai = loadAiEnv();
const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: PARALLEL_PAGES });
const { db } = database;
const embedder = createOpenRouterEmbeddings({
  apiKey: ai.OPENROUTER_API_KEY,
  baseUrl: ai.OPENROUTER_BASE_URL,
  model: ai.EMBEDDING_MODEL,
  dimension: ai.EMBEDDING_DIMENSION,
});
let failures = 0;
try {
  const storage = await createSupabaseFileStorage(loadStorageEnv());
  const sites = await db.execute<{ id: string; name: string }>(
    target === "--all"
      ? sql`select id, restaurant_name as name from sources where status = 'active' order by 2`
      : sql`select id, restaurant_name as name from sources where root_url = ${normalizeUrl(target) ?? target}`,
  );
  if (sites.length === 0) console.error(`Nessun sito trovato per ${target}`);
  for (const site of sites) {
    const pages = await listActiveVersions(db, site.id);
    const counts = { changed: 0, unchanged: 0, skipped: 0 };
    const lines: string[] = [];
    const queue = [...pages];
    const work = async () => {
      for (let page = queue.shift(); page; page = queue.shift()) {
        try {
          const result = await reindexVersion({ db, storage, embedder }, page.versionId, {
            dryRun,
          });
          counts[result.outcome] += 1;
          if (result.outcome === "skipped") lines.push(`  ${page.url}: ${result.reason}`);
          if (result.outcome !== "changed") continue;
          const { chunksBefore, chunksAfter, added, removed } = result;
          lines.push(
            `  ${page.url} · chunk ${chunksBefore} → ${chunksAfter} · righe +${added.length} −${removed.length}`,
          );
          if (showLines) {
            lines.push(...removed.map((l) => `    - ${l}`), ...added.map((l) => `    + ${l}`));
          }
        } catch (error) {
          failures += 1;
          lines.push(`  ERRORE ${page.url}: ${(error as Error).message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL_PAGES }, work));
    console.log(
      `\n${site.name}${dryRun ? " (prova)" : ""}: ${pages.length} pagine · ${counts.changed} cambiate · ${counts.unchanged} uguali · ${counts.skipped} saltate`,
    );
    for (const line of lines) console.log(line);
  }
} finally {
  await database.close();
}
if (failures > 0) process.exitCode = 1;
