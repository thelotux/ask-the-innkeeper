import type { Db, Tx } from "@platform/db/client";
import { and, eq, inArray } from "drizzle-orm";
import type { OpeningHours } from "../domain/opening-hours";
import { crawlRuns, sourceLocations, sources } from "../infra/schema";

export interface SourceLocation {
  id: string;
  sourceId: string;
  name: string;
  city: string;
  address: string | null;
  aliases: string[];
  cuisine: string[];
  openingHours: OpeningHours | null;
  hoursNote: string | null;
}

export type NewSourceLocation = Omit<SourceLocation, "id" | "sourceId">;

const columns = {
  id: sourceLocations.id,
  sourceId: sourceLocations.sourceId,
  name: sourceLocations.name,
  city: sourceLocations.city,
  address: sourceLocations.address,
  aliases: sourceLocations.aliases,
  cuisine: sourceLocations.cuisine,
  openingHours: sourceLocations.openingHours,
  hoursNote: sourceLocations.hoursNote,
};

/** Le sedi di un sito. */
export async function listLocations(db: Db | Tx, sourceId: string): Promise<SourceLocation[]> {
  return locationsQuery(db, sourceId);
}

/**
 * Le sedi di un sito, bloccate fino alla fine della transazione: un'estrazione in contemporanea
 * non può cancellarle mentre si salvano chunk che puntano a loro.
 */
export async function lockLocations(tx: Tx, sourceId: string): Promise<SourceLocation[]> {
  return locationsQuery(tx, sourceId).for("key share");
}

function locationsQuery(db: Db | Tx, sourceId: string) {
  return db
    .select(columns)
    .from(sourceLocations)
    .where(eq(sourceLocations.sourceId, sourceId))
    .orderBy(sourceLocations.city, sourceLocations.name);
}

/**
 * Sostituisce le sedi di un sito con quelle nuove. I chunk che puntavano alle vecchie tornano
 * a null (vincolo `on delete set null`): chi chiama li riassegna nella stessa transazione.
 */
export async function replaceLocations(
  tx: Tx,
  sourceId: string,
  locations: readonly NewSourceLocation[],
): Promise<SourceLocation[]> {
  await tx.delete(sourceLocations).where(eq(sourceLocations.sourceId, sourceId));
  await tx
    .update(sources)
    .set({ locationsExtractedAt: new Date() })
    .where(eq(sources.id, sourceId));
  if (locations.length === 0) return [];
  return tx
    .insert(sourceLocations)
    .values(locations.map((l) => ({ ...l, sourceId })))
    .returning(columns);
}

/**
 * Se le sedi del sito si possono estrarre adesso: nessun crawl in coda o in corso, che
 * porterebbe altre pagine. `neverExtracted` dice se il sito non le ha mai avute.
 */
export async function locationsState(
  db: Db,
  sourceId: string,
): Promise<{ crawlOpen: boolean; neverExtracted: boolean }> {
  const [open] = await db
    .select({ id: crawlRuns.id })
    .from(crawlRuns)
    .where(and(eq(crawlRuns.sourceId, sourceId), inArray(crawlRuns.status, ["queued", "running"])))
    .limit(1);
  const [source] = await db
    .select({ extractedAt: sources.locationsExtractedAt })
    .from(sources)
    .where(eq(sources.id, sourceId))
    .limit(1);
  return { crawlOpen: open !== undefined, neverExtracted: source?.extractedAt === null };
}
