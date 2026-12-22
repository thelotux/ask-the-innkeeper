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
export {
  type CreateSourceDeps,
  type CreateSourceInput,
  type CreateSourceResult,
  createSource,
  InvalidSourceError,
  SourceAlreadyExistsError,
} from "./application/create-source";
export {
  listLocations,
  locationsState,
  lockLocations,
  type NewSourceLocation,
  replaceLocations,
  type SourceLocation,
} from "./application/locations";
export type {
  CrawlQueue,
  FetchedPage,
  HttpGetText,
  PageFetcher,
  RobotsPolicy,
} from "./application/ports";
export {
  type ReconcileCrawlsDeps,
  type ReconcileCrawlsResult,
  reconcileCrawls,
  STALE_QUEUED_MS,
  STALE_RUNNING_MS,
} from "./application/reconcile-crawls";
export { RETRY_AFTER_FAILURE_HOURS, requestDueRecrawls } from "./application/recrawl";
export {
  type RequestCrawlDeps,
  type RequestCrawlResult,
  requestCrawl,
  SourceNotActiveError,
  SourceNotFoundError,
} from "./application/request-crawl";
export { type RunCrawlDeps, type RunCrawlResult, runCrawl } from "./application/run-crawl";
export { getSourceProfile, type SourceProfile } from "./application/source-profile";
export {
  type CrawlRules,
  createCrawlRules,
  DEFAULT_EXCLUDE_PATTERNS,
  validatePatterns,
} from "./domain/crawl-rules";
export {
  type LocationTerms,
  locationOfChunk,
  mentionedLocations,
  mentionsRestaurant,
  normalizePlaceText,
  withoutPlaces,
} from "./domain/location-match";
export { normalizeUrl } from "./domain/url";
export { createHttpTextClient } from "./infra/http-client";
export { createPlaywrightFetcher } from "./infra/playwright-fetcher";
export { loadRobotsPolicy } from "./infra/robots";
export { loadSitemapUrls } from "./infra/sitemap";

/** Token con cui il crawler si presenta: è quello che i siti usano nelle regole di robots.txt. */
export const CRAWLER_USER_AGENT_TOKEN = "RagCapstoneBot";
export const CRAWLER_USER_AGENT = `Mozilla/5.0 (compatible; ${CRAWLER_USER_AGENT_TOKEN}/0.1)`;
export {
  cleanOpeningHours,
  type DayHours,
  formatDayHours,
  formatOpeningHours,
  type OpeningHours,
  WEEK_DAYS,
} from "./domain/opening-hours";
export {
  type AskedTime,
  askedTime,
  asksVenueByCuisine,
  openAt,
  withAskedCuisine,
} from "./domain/opening-query";
