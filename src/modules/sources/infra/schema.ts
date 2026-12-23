import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../../identity/infra/schema";
import type { OpeningHours } from "../domain/opening-hours";

export const sourceStatus = pgEnum("source_status", ["active", "paused", "removed"]);
export const crawlRunStatus = pgEnum("crawl_run_status", [
  "queued",
  "running",
  "completed",
  "failed",
]);

/** A restaurant site to monitor. Retrieval only uses `active` sites. */
export const sources = pgTable(
  "sources",
  {
    id: uuid().primaryKey().defaultRandom(),
    restaurantName: text().notNull(),
    rootUrl: text().notNull().unique("sources_root_url_unique"),
    /**
     * The site `rootUrl` belongs to: the host without `www.` (like `siteKey` in the domain).
     * Computed by the database and unique: `x.it` and `https://www.x.it/` are the same site.
     */
    siteKey: text()
      .notNull()
      .generatedAlwaysAs(
        sql`regexp_replace(lower(substring(root_url from '^https?://([^/:?#]+)')), '^www[.]', '')`,
      )
      .unique("sources_site_key_unique"),
    status: sourceStatus().notNull().default("active"),
    crawlIntervalHours: integer().notNull().default(168),
    /**
     * Per-site rules, regular expressions on the URL path (e.g. `^/eventi/`).
     * `excludePatterns` adds to the default exclusions (blogs, archives, …);
     * `includePatterns` wins over any exclusion, to re-enable a useful section.
     */
    excludePatterns: text().array().notNull().default(sql`'{}'::text[]`),
    includePatterns: text().array().notNull().default(sql`'{}'::text[]`),
    lastCrawledAt: timestamp({ withTimezone: true }),
    /** Last extraction of the site's locations (see `source_locations`); null if never done. */
    locationsExtractedAt: timestamp({ withTimezone: true }),
    createdBy: uuid().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("sources_crawl_interval_positive", sql`${t.crawlIntervalHours} > 0`)],
);

/**
 * A restaurant location (a physical venue), extracted by a model from the site.
 * A restaurant with a single venue has one; chunks about a specific location point to it
 * (`chunks.location_id`), the others apply to the whole restaurant.
 * Every extraction rebuilds them all: the ids change.
 */
export const sourceLocations = pgTable(
  "source_locations",
  {
    id: uuid().primaryKey().defaultRandom(),
    sourceId: uuid()
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    /** What the site calls it, e.g. "RIVA9 Teramo". */
    name: text().notNull(),
    /** The town, e.g. "Teramo": it is what questions mention ("dove mangio a …"). */
    city: text().notNull(),
    address: text(),
    /** Other names of the location on the site besides the city, e.g. "Stella Polare". */
    aliases: text().array().notNull().default(sql`'{}'::text[]`),
    /** Cuisine types, main one first: "pesce", "pizza", "abruzzese". */
    cuisine: text().array().notNull().default(sql`'{}'::text[]`),
    /** Opening hours day by day; null if the site says nothing about any day. */
    openingHours: jsonb().$type<OpeningHours>(),
    /** What the daily hours don't say: contradictions between pages, seasons, exceptions. */
    hoursNote: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("source_locations_source_id_idx").on(t.sourceId)],
);

/** A single crawl of a site: used for observability and debugging. */
export const crawlRuns = pgTable(
  "crawl_runs",
  {
    id: uuid().primaryKey().defaultRandom(),
    sourceId: uuid()
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    status: crawlRunStatus().notNull().default("queued"),
    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
    pagesFound: integer().notNull().default(0),
    pagesChanged: integer().notNull().default(0),
    pagesRemoved: integer().notNull().default(0),
    error: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("crawl_runs_source_id_idx").on(t.sourceId, t.createdAt),
    // At most one crawl queued or running per site: two parallel crawls of the same site would
    // double the requests and compete for the same pages.
    uniqueIndex("crawl_runs_one_open_per_source")
      .on(t.sourceId)
      .where(sql`${t.status} in ('queued', 'running')`),
  ],
);
