import {
  cleanOpeningHours,
  getSourceProfile,
  locationOfChunk,
  replaceLocations,
  type SourceLocation,
} from "@modules/sources";
import type { LlmProvider, LlmUsage } from "@platform/ai/llm";
import type { Db } from "@platform/db/client";
import { inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  cleanCuisine,
  LOCATION_EXTRACTION_PROMPT,
  locationExtractionInput,
  type SitePage,
  withDistinctAliases,
  withRestaurantName,
} from "../domain/location-extraction";
import { chunks } from "../infra/schema";

const daySchema = z.object({
  status: z.enum(["open", "closed", "unknown"]),
  slots: z.array(z.object({ open: z.string(), close: z.string().nullable() })).max(4),
});

const extractionSchema = z.object({
  locations: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        city: z.string().min(1).max(100),
        address: z.string().max(300).nullable(),
        aliases: z.array(z.string().min(1).max(100)).max(5),
        cuisine: z.array(z.string().min(1).max(60)).max(4),
        hours: z.object({
          lun: daySchema,
          mar: daySchema,
          mer: daySchema,
          gio: daySchema,
          ven: daySchema,
          sab: daySchema,
          dom: daySchema,
        }),
        hoursNote: z.string().max(500).nullable(),
      }),
    )
    .max(30),
});

export interface ExtractLocationsDeps {
  db: Db;
  llm: LlmProvider;
}

export type ExtractLocationsResult =
  | { outcome: "skipped"; reason: string }
  | {
      outcome: "done";
      locations: SourceLocation[];
      /** Active chunks assigned to a location; the others apply to the whole restaurant. */
      assignedChunks: number;
      totalChunks: number;
      usage?: LlmUsage;
    };

type ActiveChunk = {
  id: string;
  documentId: string;
  url: string;
  title: string | null;
  heading: string | null;
  content: string;
  isHome: boolean;
};

/** The chunks of the site's active versions, home page first, in page order. */
async function activeChunksOf(db: Db, sourceId: string, rootUrl: string): Promise<ActiveChunk[]> {
  return db.execute<ActiveChunk>(sql`
    select c.id, c.document_id as "documentId", d.url, d.title, c.heading, c.content,
      (rtrim(d.url, '/') = rtrim(${rootUrl}, '/')) as "isHome"
    from chunks c
    join documents d on d.id = c.document_id
      and d.active_version_id = c.version_id
      and d.deleted_at is null
    where c.source_id = ${sourceId}
    order by "isHome" desc, d.url, c.ordinal`);
}

function pagesOf(rows: readonly ActiveChunk[]): SitePage[] {
  const pages = new Map<string, SitePage>();
  for (const row of rows) {
    const page = pages.get(row.documentId) ?? { url: row.url, title: row.title, text: "" };
    page.text += `${row.heading ? `## ${row.heading}\n` : ""}${row.content}\n\n`;
    pages.set(row.documentId, page);
  }
  return [...pages.values()];
}

/**
 * Extracts a site's locations with the model and assigns each active chunk to its location.
 * It reads the text already indexed (the chunks), it doesn't crawl again. Locations and assignments
 * are replaced in one transaction: search never sees a half-finished state.
 * A model error is rethrown (the job retries); the old locations stay.
 */
export async function extractLocations(
  deps: ExtractLocationsDeps,
  sourceId: string,
): Promise<ExtractLocationsResult> {
  const source = await getSourceProfile(deps.db, sourceId);
  if (!source) return { outcome: "skipped", reason: "sito inesistente" };
  const rows = await activeChunksOf(deps.db, sourceId, source.rootUrl);
  if (rows.length === 0) return { outcome: "skipped", reason: "nessuna pagina indicizzata" };

  const { value, usage } = await deps.llm.generateObject({
    system: LOCATION_EXTRACTION_PROMPT.system,
    messages: [
      { role: "user", content: locationExtractionInput(source.restaurantName, pagesOf(rows)) },
    ],
    // No `temperature`: with structured output OpenRouter finds no provider that accepts it for
    // Haiku 5.5 (HTTP 404, "Filter by Parameters").
    // Reasoning counts too; a chain has many locations with seven days each.
    maxTokens: 16_000,
    schema: extractionSchema,
    schemaName: "restaurant_locations",
  });

  // Two identical locations (same town and name) are a duplicate from the model.
  const seen = new Set<string>();
  const named = withDistinctAliases(
    source.restaurantName,
    value.locations.map((l) => withRestaurantName(source.restaurantName, l)),
  );
  const unique = named.filter((l) => {
    const key = `${l.city.toLowerCase()}|${l.name.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return deps.db.transaction(async (tx) => {
    const locations = await replaceLocations(
      tx,
      sourceId,
      unique.map(({ hours, ...l }) => ({
        ...l,
        cuisine: cleanCuisine(l.cuisine),
        openingHours: cleanOpeningHours(hours),
      })),
    );
    const byLocation = new Map<string, string[]>();
    for (const row of rows) {
      const locationId = locationOfChunk(
        { url: row.url, pageTitle: row.title, heading: row.heading },
        locations,
      );
      if (!locationId) continue;
      byLocation.set(locationId, [...(byLocation.get(locationId) ?? []), row.id]);
    }
    // The old locations have been deleted: the chunks are already null, assign the new ones.
    for (const [locationId, ids] of byLocation) {
      await tx.update(chunks).set({ locationId }).where(inArray(chunks.id, ids));
    }
    const assignedChunks = [...byLocation.values()].reduce((sum, ids) => sum + ids.length, 0);
    return {
      outcome: "done" as const,
      locations,
      assignedChunks,
      totalChunks: rows.length,
      ...(usage ? { usage } : {}),
    };
  });
}
