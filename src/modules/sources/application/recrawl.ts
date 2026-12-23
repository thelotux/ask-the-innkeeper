import { sql } from "drizzle-orm";
import { type RequestCrawlDeps, requestCrawl } from "./request-crawl";

/** After a failed crawl, retry after 24 hours, or sooner if the site's interval is shorter. */
export const RETRY_AFTER_FAILURE_HOURS = 24;

/** Sites per round: when many sites are due together, the next round takes the rest. */
const BATCH = 100;

/**
 * Requests a new crawl for the active sites that need one, based on their latest crawl:
 * - completed more than `crawl_interval_hours` ago;
 * - failed more than 24 hours ago (or the interval, if shorter);
 * - no crawl (shouldn't happen: `createSource` creates one right away).
 * A site with a crawl queued or running is never due: that crawl is the latest one.
 * Returns the ids of the queued CrawlRuns.
 */
export async function requestDueRecrawls(deps: RequestCrawlDeps): Promise<string[]> {
  const due = await deps.db.execute<{ id: string }>(sql`
    select s.id
    from sources s
    left join lateral (
      select r.status, r.finished_at
      from crawl_runs r
      where r.source_id = s.id
      order by r.created_at desc
      limit 1
    ) last on true
    where s.status = 'active'
      and (
        last.status is null
        or (last.status = 'completed'
            and last.finished_at <= now() - make_interval(hours => s.crawl_interval_hours))
        or (last.status = 'failed'
            and last.finished_at <= now() - make_interval(
              hours => least(s.crawl_interval_hours, ${RETRY_AFTER_FAILURE_HOURS})))
      )
    order by last.finished_at nulls first
    limit ${BATCH}
  `);

  const crawlRunIds: string[] = [];
  for (const { id } of due) {
    try {
      const { crawlRunId } = await requestCrawl(deps, id);
      crawlRunIds.push(crawlRunId);
    } catch (error) {
      // A site paused in the meantime, for example: the others carry on.
      deps.onWarning?.(`riscansione del sito ${id} non richiesta`, error);
    }
  }
  return crawlRunIds;
}
