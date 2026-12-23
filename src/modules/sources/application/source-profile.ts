import type { Db } from "@platform/db/client";
import { eq } from "drizzle-orm";
import { sources } from "../infra/schema";

export interface SourceProfile {
  id: string;
  restaurantName: string;
  rootUrl: string;
}

/** A site's name and root URL: ingestion needs them for the chunk headers. */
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
