import { hasPendingVersions } from "@modules/documents";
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
  deps: { db: Db; locations: LocationsQueue },
  sourceId: string,
  options: { changed: boolean },
): Promise<boolean> {
  const { crawlOpen, neverExtracted } = await locationsState(deps.db, sourceId);
  if (crawlOpen || !(options.changed || neverExtracted)) return false;
  if (await hasPendingVersions(deps.db, sourceId)) return false;
  await deps.locations.enqueue(sourceId);
  return true;
}
