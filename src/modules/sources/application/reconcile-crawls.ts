import type { Db } from "@platform/db/client";
import { and, eq, lt, sql } from "drizzle-orm";
import { crawlRuns } from "../infra/schema";
import type { CrawlQueue } from "./ports";

/** Un crawl dura al massimo una ventina di minuti: dopo un'ora in `running` è bloccato. */
export const STALE_RUNNING_MS = 60 * 60 * 1000;
/** Un crawl in coda da più di 10 minuti si riaccoda: se il job c'è ancora, BullMQ lo ignora. */
export const STALE_QUEUED_MS = 10 * 60 * 1000;

export interface ReconcileCrawlsDeps {
  db: Db;
  queue: CrawlQueue;
  onWarning?: (message: string, error: unknown) => void;
}

export interface ReconcileCrawlsResult {
  /** Crawl rimasti `running` troppo a lungo (worker morto), chiusi come `failed`. */
  failed: string[];
  /** Crawl `queued` da troppo tempo, rimessi in coda. */
  requeued: string[];
}

/**
 * Ripara gli stati che i job persi lasciano nel database:
 * - `running` da più di un'ora: il worker è morto e BullMQ ha rinunciato. Diventa `failed`;
 *   la riscansione lo riprende dopo 24 ore. Altrimenti il sito resterebbe bloccato per sempre
 *   (un solo crawl aperto per sito).
 * - `queued` da più di 10 minuti: il job potrebbe essere andato perso. Si riaccoda; se c'è
 *   ancora, il jobId evita il doppione.
 */
export async function reconcileCrawls(
  deps: ReconcileCrawlsDeps,
  options: { staleRunningMs?: number; staleQueuedMs?: number } = {},
): Promise<ReconcileCrawlsResult> {
  const runningMs = options.staleRunningMs ?? STALE_RUNNING_MS;
  const queuedMs = options.staleQueuedMs ?? STALE_QUEUED_MS;

  const failed = await deps.db
    .update(crawlRuns)
    .set({
      status: "failed",
      finishedAt: sql`now()`,
      error: `crawl bloccato: in corso da più di ${Math.round(runningMs / 60_000)} minuti`,
    })
    .where(
      and(
        eq(crawlRuns.status, "running"),
        lt(crawlRuns.startedAt, sql`now() - make_interval(secs => ${runningMs / 1000})`),
      ),
    )
    .returning({ id: crawlRuns.id });

  const stale = await deps.db
    .select({ id: crawlRuns.id })
    .from(crawlRuns)
    .where(
      and(
        eq(crawlRuns.status, "queued"),
        lt(crawlRuns.createdAt, sql`now() - make_interval(secs => ${queuedMs / 1000})`),
      ),
    );
  const requeued: string[] = [];
  for (const { id } of stale) {
    try {
      await deps.queue.enqueueCrawl({ crawlRunId: id });
      requeued.push(id);
    } catch (error) {
      deps.onWarning?.(`crawl ${id} non riaccodato`, error);
    }
  }
  return { failed: failed.map((r) => r.id), requeued };
}
