import { sql } from "drizzle-orm";
import { type RequestCrawlDeps, requestCrawl } from "./request-crawl";

/** Dopo un crawl fallito si riprova dopo 24 ore, o prima se l'intervallo del sito è più corto. */
export const RETRY_AFTER_FAILURE_HOURS = 24;

/** Siti per giro: con molti siti scaduti insieme, il resto lo prende il giro successivo. */
const BATCH = 100;

/**
 * Chiede un nuovo crawl per i siti attivi che ne hanno bisogno, guardando l'ultimo crawl:
 * - concluso con successo da più di `crawl_interval_hours`;
 * - fallito da più di 24 ore (o dell'intervallo, se più corto);
 * - nessun crawl (non dovrebbe succedere: `createSource` ne crea uno subito).
 * Un sito con un crawl in coda o in corso non è mai scaduto: quel crawl è l'ultimo.
 * Restituisce gli id dei CrawlRun accodati.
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
      // Un sito messo in pausa nel frattempo, per esempio: gli altri vanno avanti.
      deps.onWarning?.(`riscansione del sito ${id} non richiesta`, error);
    }
  }
  return crawlRunIds;
}
