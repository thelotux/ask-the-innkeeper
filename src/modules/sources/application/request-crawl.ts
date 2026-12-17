import type { Db } from "@platform/db/client";
import { isUniqueViolation } from "@platform/db/errors";
import { and, eq, inArray } from "drizzle-orm";
import { crawlRuns, sources } from "../infra/schema";
import type { CrawlQueue } from "./ports";

export class SourceNotFoundError extends Error {}
export class SourceNotActiveError extends Error {}

export interface RequestCrawlDeps {
  db: Db;
  queue: CrawlQueue;
  onWarning?: (message: string, error: unknown) => void;
}

export interface RequestCrawlResult {
  crawlRunId: string;
  /** `false` se c'era già un crawl in coda o in corso: si restituisce quello. */
  created: boolean;
}

async function findOpenRun(db: Db, sourceId: string) {
  const [run] = await db
    .select({ id: crawlRuns.id, status: crawlRuns.status })
    .from(crawlRuns)
    .where(and(eq(crawlRuns.sourceId, sourceId), inArray(crawlRuns.status, ["queued", "running"])))
    .limit(1);
  return run;
}

/**
 * Chiede un crawl di un sito: crea un CrawlRun `queued` e, dopo il commit, accoda il job.
 * Se c'è già un crawl in coda o in corso restituisce quello, senza crearne un secondo.
 * Se l'accodamento fallisce il CrawlRun resta `queued` e lo recupera la riconciliazione.
 */
export async function requestCrawl(
  deps: RequestCrawlDeps,
  sourceId: string,
): Promise<RequestCrawlResult> {
  const { db } = deps;
  const [source] = await db
    .select({ status: sources.status })
    .from(sources)
    .where(eq(sources.id, sourceId))
    .limit(1);
  if (!source) throw new SourceNotFoundError(`Sito ${sourceId} inesistente`);
  if (source.status !== "active") {
    throw new SourceNotActiveError(`Il sito ${sourceId} non è attivo (${source.status})`);
  }

  let result: RequestCrawlResult & { status: "queued" | "running" };
  const open = await findOpenRun(db, sourceId);
  if (open) {
    result = { crawlRunId: open.id, created: false, status: open.status as "queued" | "running" };
  } else {
    try {
      const [run] = await db
        .insert(crawlRuns)
        .values({ sourceId, status: "queued" })
        .returning({ id: crawlRuns.id });
      if (!run) throw new Error("crawl run non creato");
      result = { crawlRunId: run.id, created: true, status: "queued" };
    } catch (error) {
      // Un'altra richiesta l'ha creato nello stesso istante: l'indice unico ne ammette uno solo.
      if (!isUniqueViolation(error)) throw error;
      const concurrent = await findOpenRun(db, sourceId);
      if (!concurrent) throw error;
      result = {
        crawlRunId: concurrent.id,
        created: false,
        status: concurrent.status as "queued" | "running",
      };
    }
  }

  // Si accoda anche un crawl già `queued` esistente: se il suo job era andato perso torna in
  // coda, se c'è ancora BullMQ scarta il doppione grazie al jobId.
  if (result.status === "queued") {
    await deps.queue
      .enqueueCrawl({ crawlRunId: result.crawlRunId })
      .catch((error) => deps.onWarning?.("accodamento del crawl fallito", error));
  }
  return { crawlRunId: result.crawlRunId, created: result.created };
}
