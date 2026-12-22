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
      /** Chunk attivi assegnati a una sede; gli altri valgono per tutto il ristorante. */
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

/** I chunk delle versioni attive del sito, home per prima, in ordine di pagina. */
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
 * Ricava le sedi di un sito con il modello e assegna ogni chunk attivo alla sua sede.
 * Legge il testo già indicizzato (i chunk), non rifà il crawl. Sedi e assegnazioni si
 * sostituiscono in una transazione: la ricerca non vede mai uno stato a metà.
 * Un errore del modello si rilancia (il job ritenta); le sedi vecchie restano.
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
    // Niente `temperature`: con l'output strutturato OpenRouter non trova fornitori che la
    // accettino per Haiku 5.5 (HTTP 404, "Filter by Parameters").
    // Conta anche il ragionamento; una catena ha molte sedi con sette giorni ciascuna.
    maxTokens: 16_000,
    schema: extractionSchema,
    schemaName: "restaurant_locations",
  });

  // Due sedi uguali (stesso comune e nome) sono un doppione del modello.
  const seen = new Set<string>();
  const named = value.locations.map((l) => withRestaurantName(source.restaurantName, l));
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
    // Le vecchie sedi sono state cancellate: i chunk sono già a null, si assegnano le nuove.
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
