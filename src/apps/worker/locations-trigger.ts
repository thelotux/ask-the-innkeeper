import { hasPendingVersions } from "@modules/documents";
import { sitesWithStaleLocations } from "@modules/ingestion";
import { locationsState } from "@modules/sources";
import type { Db } from "@platform/db/client";
import type { LocationsQueue } from "../queues";

/**
 * Queues location extraction once the site is idle: crawl closed and no pages left to process. Both
 * the crawl and the ingestion workers call it, each after saving its own state: whichever finishes
 * last sees the other already closed and queues the job.
 * Looking at the pages alone is not enough: if ingestion keeps up with the crawl, it looks finished
 * after every page (11 extractions for a 16-page site).
 *
 * `changed: false` (a crawl with nothing new) only queues if the site has never had locations.
 */
export async function enqueueLocationsWhenIdle(
  deps: { db: Db; locations: Pick<LocationsQueue, "enqueue"> },
  sourceId: string,
  options: { changed: boolean },
): Promise<boolean> {
  const { crawlOpen, neverExtracted } = await locationsState(deps.db, sourceId);
  if (crawlOpen || !(options.changed || neverExtracted)) return false;
  if (await hasPendingVersions(deps.db, sourceId)) return false;
  await deps.locations.enqueue(sourceId);
  return true;
}

/**
 * Queues the extractions that `enqueueLocationsWhenIdle` missed: it is only called after a page or
 * a crawl succeeds, so if the last one fails nobody calls it. Returns how many were queued.
 */
export async function recoverMissedLocations(deps: {
  db: Db;
  locations: Pick<LocationsQueue, "recover">;
}): Promise<number> {
  let recovered = 0;
  for (const sourceId of await sitesWithStaleLocations(deps.db)) {
    const { crawlOpen } = await locationsState(deps.db, sourceId);
    if (crawlOpen || (await hasPendingVersions(deps.db, sourceId))) continue;
    if (await deps.locations.recover(sourceId)) recovered++;
  }
  return recovered;
}
