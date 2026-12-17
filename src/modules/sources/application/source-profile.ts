import type { Db } from "@platform/db/client";
import { eq } from "drizzle-orm";
import { sources } from "../infra/schema";

export interface SourceProfile {
  id: string;
  restaurantName: string;
  rootUrl: string;
}

/** Nome e URL radice di un sito: servono all'ingestion per l'intestazione dei chunk. */
export async function getSourceProfile(
  db: Db,
  sourceId: string,
): Promise<SourceProfile | undefined> {
  const [row] = await db
    .select({ id: sources.id, restaurantName: sources.restaurantName, rootUrl: sources.rootUrl })
    .from(sources)
    .where(eq(sources.id, sourceId))
    .limit(1);
  return row;
}
