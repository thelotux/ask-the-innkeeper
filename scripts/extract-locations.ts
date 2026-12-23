/**
 * Extracts a restaurant's locations from its site and assigns them to the chunks right away (no
 * queue).
 * The worker does this on its own after ingestion; this is for sites already indexed and for
 * testing.
 *
 * Usage: bun run extract-locations https://riva9.example/   (or --all)
 */
import { extractLocations } from "@modules/ingestion";
import { formatOpeningHours, normalizeUrl } from "@modules/sources";
import { loadAiEnv } from "@platform/ai/embeddings";
import { createOpenRouterLlm } from "@platform/ai/llm";
import { loadEnv } from "@platform/config/env";
import { createDatabase } from "@platform/db/client";
import { sql } from "drizzle-orm";

const arg = process.argv[2];
if (!arg) {
  console.error("Uso: bun run extract-locations <url del sito> | --all");
  process.exit(1);
}

const ai = loadAiEnv();
const database = createDatabase({ url: loadEnv().DATABASE_URL, maxConnections: 2 });
const llm = createOpenRouterLlm({
  apiKey: ai.OPENROUTER_API_KEY,
  baseUrl: ai.OPENROUTER_BASE_URL,
  model: ai.LOCATION_MODEL,
});
try {
  const rows = await database.db.execute<{ id: string; restaurantName: string; rootUrl: string }>(
    arg === "--all"
      ? sql`select id, restaurant_name as "restaurantName", root_url as "rootUrl"
            from sources where status = 'active' order by restaurant_name`
      : sql`select id, restaurant_name as "restaurantName", root_url as "rootUrl"
            from sources where root_url = ${normalizeUrl(arg) ?? arg}`,
  );
  if (rows.length === 0) console.error(`Nessun sito trovato per ${arg}`);
  for (const source of rows) {
    const start = performance.now();
    const result = await extractLocations({ db: database.db, llm }, source.id);
    const ms = Math.round(performance.now() - start);
    console.log(`\n${source.restaurantName} (${source.rootUrl}) · ${ms} ms`);
    if (result.outcome !== "done") {
      console.log(`  saltato: ${result.reason}`);
      continue;
    }
    for (const l of result.locations) {
      const aliases = l.aliases.length > 0 ? ` · anche "${l.aliases.join('", "')}"` : "";
      console.log(`  - ${l.name} · ${l.city}${l.address ? ` · ${l.address}` : ""}${aliases}`);
      console.log(`      cucina: ${l.cuisine.join(", ") || "non indicata"}`);
      console.log(
        `      ${l.openingHours ? formatOpeningHours(l.openingHours) : "orari non indicati"}`,
      );
      if (l.hoursNote) console.log(`      nota: ${l.hoursNote}`);
    }
    if (result.locations.length === 0) console.log("  nessuna sede trovata");
    const cost = result.usage?.cost !== undefined ? ` · ${result.usage.cost.toFixed(4)} $` : "";
    console.log(`  chunk con una sede: ${result.assignedChunks} su ${result.totalChunks}${cost}`);
  }
} finally {
  await database.close();
}
