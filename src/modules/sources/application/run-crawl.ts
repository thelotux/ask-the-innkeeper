import { type DocumentsDeps, markMissingPages, registerVersion } from "@modules/documents";
import type { Db } from "@platform/db/client";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createCrawlRules } from "../domain/crawl-rules";
import { loadRobotsPolicy } from "../infra/robots";
import { crawlRuns, sources } from "../infra/schema";
import { loadSitemapUrls } from "../infra/sitemap";
import { type CrawlLimits, type CrawlReport, crawlSite, DEFAULT_CRAWL_LIMITS } from "./crawl-site";
import type { HttpGetText, PageFetcher } from "./ports";

export interface RunCrawlDeps {
  db: Db;
  /** Dipendenze di `documents` per salvare le pagine. */
  documents: DocumentsDeps;
  /** Un browser nuovo per ogni crawl: un crash di Chromium non si trascina sui crawl successivi. */
  createFetcher(): Promise<PageFetcher>;
  httpGet: HttpGetText;
  userAgentToken: string;
  limits?: CrawlLimits;
  sleep?: (ms: number) => Promise<void>;
}

export type RunCrawlResult =
  | { outcome: "skipped"; reason: string }
  | { outcome: "failed"; reason: string }
  | {
      outcome: "completed";
      sourceId: string;
      pagesFound: number;
      pagesChanged: number;
      pagesRemoved: number;
      report: CrawlReport;
    };

/** Codici con cui il server dice che una pagina non esiste più (e non che è irraggiungibile). */
const GONE = new Set([404, 410]);

const shorten = (text: string) => (text.length > 2000 ? `${text.slice(0, 2000)}…` : text);

/**
 * Esegue un crawl richiesto con `requestCrawl`: scansiona il sito e salva ogni pagina con
 * `documents.registerVersion`; a crawl completo nasconde le pagine sparite.
 * È idempotente: un crawl già concluso non si riesegue. Se lancia un errore il CrawlRun torna
 * `queued` (verrà ritentato) oppure, all'ultimo tentativo, diventa `failed`.
 */
export async function runCrawl(
  deps: RunCrawlDeps,
  crawlRunId: string,
  options: { isLastAttempt: boolean },
): Promise<RunCrawlResult> {
  const { db } = deps;
  const [run] = await db
    .select({
      status: crawlRuns.status,
      sourceId: sources.id,
      sourceStatus: sources.status,
      rootUrl: sources.rootUrl,
      excludePatterns: sources.excludePatterns,
      includePatterns: sources.includePatterns,
    })
    .from(crawlRuns)
    .innerJoin(sources, eq(sources.id, crawlRuns.sourceId))
    .where(eq(crawlRuns.id, crawlRunId))
    .limit(1);

  if (!run) return { outcome: "skipped", reason: "crawl inesistente" };
  // Un job doppione (o ripreso dopo la fine) non rifà il lavoro.
  if (run.status === "completed" || run.status === "failed") {
    return { outcome: "skipped", reason: `crawl già ${run.status}` };
  }

  // Ogni aggiornamento vale solo se il crawl è ancora aperto: se nel frattempo la
  // riconciliazione l'ha chiuso come bloccato, questo job non lo riapre.
  const isOpen = and(
    eq(crawlRuns.id, crawlRunId),
    inArray(crawlRuns.status, ["queued", "running"]),
  );
  const finish = (values: Partial<typeof crawlRuns.$inferInsert>) =>
    db
      .update(crawlRuns)
      .set({ finishedAt: sql`now()`, ...values })
      .where(isOpen);

  if (run.sourceStatus !== "active") {
    const reason = `il sito non è attivo (${run.sourceStatus})`;
    await finish({ status: "failed", error: reason });
    return { outcome: "failed", reason };
  }

  const started = await db
    .update(crawlRuns)
    .set({ status: "running", startedAt: sql`now()`, error: null })
    .where(isOpen)
    .returning({ id: crawlRuns.id });
  if (started.length === 0) return { outcome: "skipped", reason: "crawl chiuso nel frattempo" };

  let fetcher: PageFetcher | undefined;
  try {
    fetcher = await deps.createFetcher();
    const activeFetcher = fetcher;
    let pagesChanged = 0;

    const report = await crawlSite({
      rootUrl: run.rootUrl,
      rules: createCrawlRules(run),
      limits: deps.limits ?? DEFAULT_CRAWL_LIMITS,
      env: {
        fetcher: activeFetcher,
        loadRobots: (origin) => loadRobotsPolicy(origin, deps.httpGet, deps.userAgentToken),
        loadSitemapUrls: (candidates) => loadSitemapUrls(candidates, deps.httpGet),
        sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      },
      onPage: async (page) => {
        const saved = await registerVersion(deps.documents, {
          sourceId: run.sourceId,
          crawlRunId,
          url: page.url,
          title: page.title,
          kind: page.kind,
          contentType: page.contentType,
          httpStatus: page.status,
          contentHash: page.contentHash,
          body: page.body,
          fetchedAt: new Date(),
        });
        if (saved.outcome === "created") pagesChanged++;
      },
    });

    if (report.robotsUnavailable) {
      const reason = `robots.txt non leggibile: ${report.robotsUnavailable}`;
      await finish({ status: "failed", error: shorten(reason) });
      return { outcome: "failed", reason };
    }

    // Nemmeno una pagina scaricata: il sito non è stato letto, si ritenta come un fallimento.
    if (report.pageUrls.length === 0 && report.failures.length > 0) {
      const reason = `nessuna pagina scaricata: ${report.failures
        .map((f) => `${f.url} (${f.reason})`)
        .join("; ")}`;
      await finish({ status: "failed", error: shorten(reason) });
      return { outcome: "failed", reason };
    }

    // Le pagine sparite si cercano solo se il crawl ha visto tutto il sito e ha trovato
    // qualcosa. Una pagina non scaricata per un errore temporaneo (timeout, 5xx) non è sparita:
    // si considera "vista"; solo 404 e 410 dicono che non c'è più.
    let pagesRemoved = 0;
    if (!report.truncated && report.pageUrls.length > 0) {
      const stillThere = report.failures
        .filter((f) => f.status === undefined || !GONE.has(f.status))
        .map((f) => f.url);
      pagesRemoved = await markMissingPages(db, {
        sourceId: run.sourceId,
        seenUrls: [...report.pageUrls, ...stillThere],
      });
    }

    const failuresNote =
      report.failures.length > 0
        ? `${report.failures.length} pagine non scaricate: ${report.failures
            .map((f) => `${f.url} (${f.reason})`)
            .join("; ")}`
        : null;
    await finish({
      status: "completed",
      pagesFound: report.pageUrls.length,
      pagesChanged,
      pagesRemoved,
      error: failuresNote && shorten(failuresNote),
    });
    await db
      .update(sources)
      .set({ lastCrawledAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(sources.id, run.sourceId));

    return {
      outcome: "completed",
      sourceId: run.sourceId,
      pagesFound: report.pageUrls.length,
      pagesChanged,
      pagesRemoved,
      report,
    };
  } catch (error) {
    const message = shorten((error as Error).message);
    await (options.isLastAttempt
      ? finish({ status: "failed", error: message })
      : db.update(crawlRuns).set({ status: "queued", error: message }).where(isOpen));
    throw error;
  } finally {
    await fetcher?.close();
  }
}
