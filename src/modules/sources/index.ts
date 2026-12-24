/**
 * Public API of the sources module: the restaurant sites and their crawling.
 * Other modules and the apps import only from here.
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
export { isPublicAddress } from "./domain/public-address";
export { normalizeUrl } from "./domain/url";
export { createHttpTextClient } from "./infra/http-client";
export { createPlaywrightFetcher } from "./infra/playwright-fetcher";
export { type PublicProxy, startPublicProxy } from "./infra/public-proxy";
export { loadRobotsPolicy } from "./infra/robots";
export { loadSitemapUrls } from "./infra/sitemap";

/** Token the crawler identifies itself with: the one sites use in their robots.txt rules. */
export const CRAWLER_USER_AGENT_TOKEN = "InnkeeperBot";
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
