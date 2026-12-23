import { createHash } from "node:crypto";
import type { CrawlRules } from "../domain/crawl-rules";
import { isSameSite, normalizeUrl } from "../domain/url";
import type { FetchedPage, PageFetcher, RobotsPolicy } from "./ports";

export interface CrawlLimits {
  maxPages: number;
  /** Maximum depth of the links followed: 0 = home page, 1 = links on the home page, … */
  maxDepth: number;
  /** Minimum pause between two requests to the same site. */
  minDelayMs: number;
  /** Cap on the pause requested by robots.txt (Crawl-delay), so it can't block the worker. */
  maxDelayMs: number;
}

export const DEFAULT_CRAWL_LIMITS: CrawlLimits = {
  maxPages: 50,
  maxDepth: 3,
  minDelayMs: 1_000,
  maxDelayMs: 10_000,
};

/** A successfully downloaded page, ready to be saved as a version. */
export interface CrawledPage {
  /** Canonical URL (after redirects and normalisation): identifies the page. */
  url: string;
  kind: "html" | "pdf";
  status: number;
  contentType: string;
  title: string | null;
  body: Uint8Array;
  /** Content hash: if it doesn't change between two crawls, the page hasn't changed. */
  contentHash: string;
  depth: number;
}

export interface CrawlFailure {
  url: string;
  reason: string;
  /** HTTP status, if the server responded with an error; absent for network errors or timeouts. */
  status?: number;
}

export interface CrawlReport {
  /** Canonical URLs of the pages downloaded successfully. */
  pageUrls: string[];
  failures: CrawlFailure[];
  skipped: { robots: number; rules: number; offSite: number; notAPage: number };
  /**
   * `true` if the crawl stopped at the page limit with other URLs still to visit.
   * In that case the pages not seen must not be treated as gone.
   */
  truncated: boolean;
  /** Set if the site's robots.txt could not be read: the crawl downloaded nothing. */
  robotsUnavailable: string | null;
}

export interface CrawlEnvironment {
  fetcher: PageFetcher;
  /** robots.txt of an origin (scheme + host). Called once per origin. */
  loadRobots(origin: string): Promise<RobotsPolicy>;
  /** URLs of the pages listed in the candidate sitemaps. */
  loadSitemapUrls(candidates: string[]): Promise<string[]>;
  sleep(ms: number): Promise<void>;
}

export interface CrawlSiteInput {
  rootUrl: string;
  rules: CrawlRules;
  limits?: CrawlLimits;
  env: CrawlEnvironment;
  /** Called for each downloaded page. If it throws, the crawl stops. */
  onPage(page: CrawledPage): Promise<void>;
  signal?: AbortSignal;
}

/** Content hash: visible text for HTML (ignores markup and scripts), bytes for PDFs. */
export function contentHash(page: Pick<FetchedPage, "kind" | "text" | "body">): string {
  const hash = createHash("sha256");
  if (page.kind === "html") {
    hash.update((page.text ?? "").replace(/\s+/g, " ").trim());
  } else {
    hash.update(page.body);
  }
  return hash.digest("hex");
}

/**
 * Visits a site breadth-first (the home page and the sitemap pages first, then their links), one
 * request at a time and with a pause between requests, respecting robots.txt, the exclusion rules
 * and the limits. It saves nothing: it hands the pages to `onPage`.
 */
export async function crawlSite(input: CrawlSiteInput): Promise<CrawlReport> {
  const limits = input.limits ?? DEFAULT_CRAWL_LIMITS;
  const { env, rules } = input;
  const rootUrl = normalizeUrl(input.rootUrl);
  if (!rootUrl) throw new Error(`URL del sito non valido: ${input.rootUrl}`);

  const report: CrawlReport = {
    pageUrls: [],
    failures: [],
    skipped: { robots: 0, rules: 0, offSite: 0, notAPage: 0 },
    truncated: false,
    robotsUnavailable: null,
  };

  const robotsByOrigin = new Map<string, Promise<RobotsPolicy>>();
  const robotsFor = (url: string) => {
    const origin = new URL(url).origin;
    let robots = robotsByOrigin.get(origin);
    if (!robots) {
      robots = env.loadRobots(origin);
      robotsByOrigin.set(origin, robots);
    }
    return robots;
  };

  const rootRobots = await robotsFor(rootUrl);
  if (rootRobots.unavailableReason) {
    report.robotsUnavailable = rootRobots.unavailableReason;
    return report;
  }

  // URLs already queued or downloaded, in canonical form: each is visited only once.
  const seen = new Set<string>();
  const queue: { url: string; depth: number }[] = [];
  // Canonical URLs already handed to onPage.
  const delivered = new Set<string>();

  const enqueue = (candidate: string, depth: number, base?: string) => {
    const url = normalizeUrl(candidate, base);
    if (!url || seen.has(url)) return;
    seen.add(url);
    if (!isSameSite(url, rootUrl)) {
      report.skipped.offSite++;
      return;
    }
    if (rules.skipReason(url)) {
      report.skipped.rules++;
      return;
    }
    queue.push({ url, depth });
  };

  enqueue(rootUrl, 0);
  const sitemapCandidates =
    rootRobots.sitemaps.length > 0
      ? rootRobots.sitemaps
      : [new URL("/sitemap.xml", rootUrl).toString()];
  for (const url of await env.loadSitemapUrls(sitemapCandidates)) enqueue(url, 1);

  const delayMs = Math.min(
    Math.max(limits.minDelayMs, rootRobots.crawlDelayMs ?? 0),
    limits.maxDelayMs,
  );
  let requests = 0;

  while (queue.length > 0) {
    // Failed requests are capped too: a site full of broken links must not keep the worker busy
    // forever.
    if (report.pageUrls.length >= limits.maxPages || requests >= limits.maxPages * 2) {
      report.truncated = true;
      break;
    }
    input.signal?.throwIfAborted();
    const item = queue.shift();
    if (!item) break;

    if (!(await robotsFor(item.url)).isAllowed(item.url)) {
      report.skipped.robots++;
      continue;
    }

    if (requests > 0) await env.sleep(delayMs);
    requests++;

    let fetched: FetchedPage;
    try {
      fetched = await env.fetcher.fetch(item.url);
    } catch (error) {
      report.failures.push({ url: item.url, reason: (error as Error).message });
      continue;
    }

    // After a redirect the page must be identified by its final URL.
    const finalUrl = normalizeUrl(fetched.finalUrl) ?? item.url;
    if (finalUrl !== item.url) {
      if (!isSameSite(finalUrl, rootUrl)) {
        report.skipped.offSite++;
        continue;
      }
      seen.add(finalUrl);
      // The rules and robots.txt apply to where the redirect leads, not only to where it starts.
      if (rules.skipReason(finalUrl)) {
        report.skipped.rules++;
        continue;
      }
      if (!(await robotsFor(finalUrl)).isAllowed(finalUrl)) {
        report.skipped.robots++;
        continue;
      }
    }
    // The same page can be reached in two ways: a direct link and a redirect.
    if (delivered.has(finalUrl)) continue;

    if (fetched.status >= 400) {
      report.failures.push({
        url: item.url,
        reason: `HTTP ${fetched.status}`,
        status: fetched.status,
      });
      continue;
    }
    if (fetched.kind === "other") {
      report.skipped.notAPage++;
      continue;
    }

    delivered.add(finalUrl);
    report.pageUrls.push(finalUrl);
    await input.onPage({
      url: finalUrl,
      kind: fetched.kind,
      status: fetched.status,
      contentType: fetched.contentType,
      title: fetched.title,
      body: fetched.body,
      contentHash: contentHash(fetched),
      depth: item.depth,
    });

    if (fetched.kind === "html" && item.depth < limits.maxDepth) {
      for (const link of fetched.links) enqueue(link, item.depth + 1, finalUrl);
    }
  }

  return report;
}
