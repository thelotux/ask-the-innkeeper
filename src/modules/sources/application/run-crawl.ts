import {
  type DocumentsDeps,
  markGonePages,
  markMissingPages,
  registerVersion,
} from "@modules/documents";
import type { Db } from "@platform/db/client";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createCrawlRules } from "../domain/crawl-rules";
import { loadRobotsPolicy } from "../infra/robots";
import { crawlRuns, sources } from "../infra/schema";
import { loadSitemapUrls } from "../infra/sitemap";
import {
  type CrawlFailure,
  type CrawlLimits,
  type CrawlReport,
  crawlSite,
  DEFAULT_CRAWL_LIMITS,
} from "./crawl-site";
import type { HttpGetText, PageFetcher } from "./ports";

export interface RunCrawlDeps {
  db: Db;
  /** The `documents` dependencies needed to save the pages. */
  documents: DocumentsDeps;
  /** A new browser for each crawl: a Chromium crash doesn't carry over to later crawls. */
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

/** Status codes that mean a page no longer exists (and not that it is unreachable). */
const GONE = new Set([404, 410]);

const shorten = (text: string) => (text.length > 2000 ? `${text.slice(0, 2000)}…` : text);

/**
 * Runs a crawl requested with `requestCrawl`: crawls the site and saves each page with
 * `documents.registerVersion`; when the crawl is complete it hides the pages that are gone.
 * Idempotent: a finished crawl is not run again. If it throws, the CrawlRun goes back to `queued`
 * (it will be retried) or, on the last attempt, becomes `failed`.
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
  // A duplicate job (or one resumed after the end) doesn't redo the work.
  if (run.status === "completed" || run.status === "failed") {
    return { outcome: "skipped", reason: `crawl già ${run.status}` };
  }

  // Every update only applies if the crawl is still open: if reconciliation has closed it as stuck
  // in the meantime, this job doesn't reopen it.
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

    // Not a single page downloaded: the site was not read, so retry as after a failure.
    if (report.pageUrls.length === 0 && report.failures.length > 0) {
      const reason = `nessuna pagina scaricata: ${report.failures
        .map((f) => `${f.url} (${f.reason})`)
        .join("; ")}`;
      await finish({ status: "failed", error: shorten(reason) });
      return { outcome: "failed", reason };
    }

    // Pages not seen are gone only if the crawl saw the whole site. A temporary error (timeout, 5xx)
    // on one page also hides the pages linked only from there, so in that case, and when the crawl
    // was truncated, only the pages that answered 404 or 410 are removed.
    let pagesRemoved = 0;
    if (report.pageUrls.length > 0) {
      const isGone = (f: CrawlFailure) => f.status !== undefined && GONE.has(f.status);
      const sawWholeSite = !report.truncated && report.failures.every(isGone);
      pagesRemoved = sawWholeSite
        ? await markMissingPages(db, { sourceId: run.sourceId, seenUrls: report.pageUrls })
        : await markGonePages(db, {
            sourceId: run.sourceId,
            goneUrls: report.failures.filter(isGone).map((f) => f.url),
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
