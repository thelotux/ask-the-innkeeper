/**
 * The crawl's external dependencies, as interfaces: the crawl loop is tested with fakes, the real
 * implementations (Playwright, fetch) are in infra/.
 */

export type PageKind = "html" | "pdf" | "other";

export interface FetchedPage {
  requestedUrl: string;
  /** URL after redirects. */
  finalUrl: string;
  status: number;
  contentType: string;
  kind: PageKind;
  /** The file to keep: HTML after the JavaScript has run (UTF-8), or the PDF. */
  body: Uint8Array;
  /** Visible text of the page (HTML only). */
  text: string | null;
  title: string | null;
  /** Absolute links found in the page (HTML only). */
  links: string[];
}

export interface PageFetcher {
  fetch(url: string): Promise<FetchedPage>;
  close(): Promise<void>;
}

export interface HttpTextResponse {
  status: number;
  body: string;
}

/** Plain GET for service files (robots.txt, sitemaps), which don't need a browser. */
export type HttpGetText = (url: string) => Promise<HttpTextResponse>;

export interface RobotsPolicy {
  isAllowed(url: string): boolean;
  /** Pause between two requests asked for by the site, if declared. */
  crawlDelayMs: number | null;
  sitemaps: string[];
  /** Set if robots.txt could not be read and everything is therefore disallowed. */
  unavailableReason: string | null;
}

/**
 * Crawl queue. `apps` connects it to BullMQ; the job uses `crawlRunId` as its id, so queueing the
 * same crawl twice doesn't run it twice.
 */
export interface CrawlQueue {
  enqueueCrawl(job: { crawlRunId: string }): Promise<void>;
}
