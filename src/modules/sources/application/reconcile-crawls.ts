import type { Db } from "@platform/db/client";
import { and, eq, lt, sql } from "drizzle-orm";
import { crawlRuns } from "../infra/schema";
import type { CrawlQueue } from "./ports";

/** A crawl takes about twenty minutes at most: after an hour in `running` it is stuck. */
export const STALE_RUNNING_MS = 60 * 60 * 1000;
/**
 * A crawl queued for more than 10 minutes is queued again: if the job is still there, BullMQ
 * ignores it.
 */
export const STALE_QUEUED_MS = 10 * 60 * 1000;

export interface ReconcileCrawlsDeps {
  db: Db;
  queue: CrawlQueue;
  onWarning?: (message: string, error: unknown) => void;
}

export interface ReconcileCrawlsResult {
  /** Crawls left in `running` for too long (dead worker), closed as `failed`. */
  failed: string[];
  /** Crawls in `queued` for too long, put back in the queue. */
  requeued: string[];
}

/**
 * Repairs the states that lost jobs leave in the database:
 * - `running` for more than an hour: the worker died and BullMQ gave up. It becomes `failed`, and
 *   the periodic recrawl picks it up after 24 hours. Otherwise the site would be blocked forever
 *   (only one open crawl per site).
 * - `queued` for more than 10 minutes: the job may have been lost. It is queued again; if it is
 *   still there, the jobId prevents a duplicate.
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
