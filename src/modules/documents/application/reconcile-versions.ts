import type { Db } from "@platform/db/client";
import { and, eq, lt, sql } from "drizzle-orm";
import { documentVersions } from "../infra/schema";
import type { VersionNotifier } from "./ports";

/** Una versione `fetched` da più di 10 minuti si rimette in coda per l'ingestion. */
export const STALE_FETCHED_MS = 10 * 60 * 1000;

/** Versioni per giro: le altre le prende il giro successivo. */
const BATCH = 500;

/**
 * Rinotifica le versioni rimaste `fetched`: la notifica dopo il commit può essersi persa
 * (Redis giù, crash). Se il job di ingestion c'è ancora, il jobId evita il doppione.
 * Le versioni `processing` bloccate le gestirà l'ingestion, che sa quanto dura.
 * Restituisce gli id delle versioni rinotificate.
 */
export async function renotifyStaleVersions(
  deps: {
    db: Db;
    notifier: VersionNotifier;
    onWarning?: (message: string, error: unknown) => void;
  },
  options: { staleFetchedMs?: number } = {},
): Promise<string[]> {
  const ms = options.staleFetchedMs ?? STALE_FETCHED_MS;
  const stale = await deps.db
    .select({
      versionId: documentVersions.id,
      documentId: documentVersions.documentId,
      sourceId: documentVersions.sourceId,
    })
    .from(documentVersions)
    .where(
      and(
        eq(documentVersions.status, "fetched"),
        lt(documentVersions.createdAt, sql`now() - make_interval(secs => ${ms / 1000})`),
      ),
    )
    .orderBy(documentVersions.createdAt)
    .limit(BATCH);

  const renotified: string[] = [];
  for (const event of stale) {
    try {
      await deps.notifier.versionFetched(event);
      renotified.push(event.versionId);
    } catch (error) {
      deps.onWarning?.(`versione ${event.versionId} non rinotificata`, error);
    }
  }
  return renotified;
}
