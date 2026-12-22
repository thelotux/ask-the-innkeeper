import { hasPendingVersions } from "@modules/documents";
import { locationsState } from "@modules/sources";
import type { Db } from "@platform/db/client";
import type { LocationsQueue } from "../queues";

/**
 * Accoda l'estrazione delle sedi quando il sito è fermo: crawl chiuso e nessuna pagina da
 * elaborare. La chiamano sia il worker del crawl sia quello dell'ingestion, ognuno dopo aver
 * salvato il proprio stato: chi finisce per ultimo vede l'altro già chiuso e accoda.
 * Guardare solo le pagine non basta: se l'ingestion tiene il passo del crawl, dopo ogni
 * pagina sembra finita (11 estrazioni per un sito di 16 pagine).
 *
 * `changed: false` (un crawl senza novità) accoda solo se il sito non ha mai avuto le sedi.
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
