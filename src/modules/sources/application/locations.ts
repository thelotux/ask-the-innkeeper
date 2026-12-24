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

/** A site's locations. */
export async function listLocations(db: Db | Tx, sourceId: string): Promise<SourceLocation[]> {
  return locationsQuery(db, sourceId);
}

/**
 * A site's locations, locked until the end of the transaction: a concurrent extraction can't delete
 * them while chunks pointing to them are being saved.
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
 * Replaces a site's locations with the new ones. Chunks that pointed to the old ones go back to
 * null (`on delete set null` constraint): the caller reassigns them in the same transaction.
 * `extractedAt` is when the pages were read: those activated later still have to be looked at.
 */
export async function replaceLocations(
  tx: Tx,
  sourceId: string,
  locations: readonly NewSourceLocation[],
  extractedAt: Date,
): Promise<SourceLocation[]> {
  await tx.delete(sourceLocations).where(eq(sourceLocations.sourceId, sourceId));
  await tx
    .update(sources)
    .set({ locationsExtractedAt: extractedAt })
    .where(eq(sources.id, sourceId));
  if (locations.length === 0) return [];
  return tx
    .insert(sourceLocations)
    .values(locations.map((l) => ({ ...l, sourceId })))
    .returning(columns);
}

/**
 * Whether the site's locations can be extracted now: no crawl queued or running, which would bring
 * in more pages. `neverExtracted` says whether the site has never had them.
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
