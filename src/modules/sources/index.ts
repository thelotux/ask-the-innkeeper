/**
 * API pubblica del modulo sources: i siti dei ristoranti e il loro crawling.
 * Gli altri moduli e le app importano solo da qui.
 */
export {
  type CrawledPage,
  type CrawlFailure,
  type CrawlLimits,
  type CrawlReport,
  type CrawlSiteInput,
  crawlSite,
  DEFAULT_CRAWL_LIMITS,
} from "./application/crawl-site";
export type { FetchedPage, PageFetcher, RobotsPolicy } from "./application/ports";
export {
  type CrawlRules,
  createCrawlRules,
  DEFAULT_EXCLUDE_PATTERNS,
  validatePatterns,
} from "./domain/crawl-rules";
export { normalizeUrl } from "./domain/url";
export { createHttpTextClient } from "./infra/http-client";
export { createPlaywrightFetcher } from "./infra/playwright-fetcher";
export { loadRobotsPolicy } from "./infra/robots";
export { loadSitemapUrls } from "./infra/sitemap";

/** Token con cui il crawler si presenta: è quello che i siti usano nelle regole di robots.txt. */
export const CRAWLER_USER_AGENT_TOKEN = "RagCapstoneBot";
export const CRAWLER_USER_AGENT = `Mozilla/5.0 (compatible; ${CRAWLER_USER_AGENT_TOKEN}/0.1)`;
