import type { Db } from "@platform/db/client";
import { and, eq, lt, or, sql } from "drizzle-orm";
import { documentVersions } from "../infra/schema";
import type { VersionNotifier } from "./ports";

/** Una versione `fetched` da più di 10 minuti si rimette in coda per l'ingestion. */
export const STALE_FETCHED_MS = 10 * 60 * 1000;
/**
 * Una versione `processing` creata da più di 30 minuti: l'ingestion dura secondi (minuti con
 * gli embedding), quindi il job è andato perso o BullMQ ha rinunciato. Si rimette in coda;
 * `startProcessing` accetta di ripartire da `processing`.
 */
export const STALE_PROCESSING_MS = 30 * 60 * 1000;

/** Versioni per giro: le altre le prende il giro successivo. */
const BATCH = 500;

/**
 * Rinotifica le versioni rimaste `fetched` (la notifica dopo il commit può essersi persa:
 * Redis giù, crash) o bloccate in `processing` (job perso a metà). Se il job di ingestion c'è
 * ancora, il jobId evita il doppione.
 * Restituisce gli id delle versioni rinotificate.
 */
export async function renotifyStaleVersions(
  deps: {
    db: Db;
    notifier: VersionNotifier;
    onWarning?: (message: string, error: unknown) => void;
  },
  options: { staleFetchedMs?: number; staleProcessingMs?: number } = {},
): Promise<string[]> {
  const fetchedMs = options.staleFetchedMs ?? STALE_FETCHED_MS;
  const processingMs = options.staleProcessingMs ?? STALE_PROCESSING_MS;
  const olderThan = (ms: number) =>
    lt(documentVersions.createdAt, sql`now() - make_interval(secs => ${ms / 1000})`);
  const stale = await deps.db
    .select({
      versionId: documentVersions.id,
      documentId: documentVersions.documentId,
      sourceId: documentVersions.sourceId,
    })
    .from(documentVersions)
    .where(
      or(
        and(eq(documentVersions.status, "fetched"), olderThan(fetchedMs)),
        and(eq(documentVersions.status, "processing"), olderThan(processingMs)),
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
