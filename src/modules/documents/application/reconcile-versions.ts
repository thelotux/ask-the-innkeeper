import type { Db } from "@platform/db/client";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { documentVersions } from "../infra/schema";
import type { VersionNotifier } from "./ports";

/** A version in `fetched` for more than 10 minutes is queued for ingestion again. */
export const STALE_FETCHED_MS = 10 * 60 * 1000;
/**
 * A version in `processing` or `ready` created more than 30 minutes ago: ingestion takes seconds
 * (minutes with embeddings), so the job was lost or BullMQ gave up. It is queued again: from
 * `processing` it starts over, from `ready` only the activation is left.
 */
export const STALE_PROCESSING_MS = 30 * 60 * 1000;

/** Versions per round: the next round picks up the rest. */
const BATCH = 500;

/**
 * Notifies again the versions left in `fetched` (the notification after the commit may have been
 * lost: Redis down, a crash) or stuck in `processing` or `ready` (job lost halfway). If the ingestion job is
 * still there, the jobId prevents a duplicate.
 * Returns the ids of the versions notified.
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
        and(inArray(documentVersions.status, ["processing", "ready"]), olderThan(processingMs)),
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
