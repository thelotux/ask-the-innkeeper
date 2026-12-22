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

/** Un sito di un ristorante da monitorare. Il retrieval usa solo siti `active`. */
export const sources = pgTable(
  "sources",
  {
    id: uuid().primaryKey().defaultRandom(),
    restaurantName: text().notNull(),
    rootUrl: text().notNull().unique("sources_root_url_unique"),
    /**
     * Il sito a cui appartiene `rootUrl`: l'host senza `www.` (come `siteKey` nel dominio).
     * Calcolata dal database e unica: `x.it` e `https://www.x.it/` sono lo stesso sito.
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
     * Regole per sito, espressioni regolari sul percorso dell'URL (es. `^/eventi/`).
     * `excludePatterns` si somma alle esclusioni di default (blog, archivi, …);
     * `includePatterns` vince su qualsiasi esclusione, per riattivare una sezione utile.
     */
    excludePatterns: text().array().notNull().default(sql`'{}'::text[]`),
    includePatterns: text().array().notNull().default(sql`'{}'::text[]`),
    lastCrawledAt: timestamp({ withTimezone: true }),
    /** Ultima estrazione delle sedi dal sito (vedi `source_locations`); null se mai fatta. */
    locationsExtractedAt: timestamp({ withTimezone: true }),
    createdBy: uuid().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("sources_crawl_interval_positive", sql`${t.crawlIntervalHours} > 0`)],
);

/**
 * Una sede del ristorante (un locale fisico), ricavata da un modello leggendo il sito.
 * Un ristorante con una sola sede ne ha una; i chunk che parlano di una sede precisa
 * puntano a lei (`chunks.location_id`), gli altri valgono per tutto il ristorante.
 * Si rifanno tutte a ogni estrazione: gli id cambiano.
 */
export const sourceLocations = pgTable(
  "source_locations",
  {
    id: uuid().primaryKey().defaultRandom(),
    sourceId: uuid()
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    /** Come la chiama il sito, es. "RIVA9 Teramo". */
    name: text().notNull(),
    /** Il comune, es. "Teramo": è quello che le domande nominano ("dove mangio a …"). */
    city: text().notNull(),
    address: text(),
    /** Altri nomi della sede sul sito oltre alla città, es. "Stella Polare". */
    aliases: text().array().notNull().default(sql`'{}'::text[]`),
    /** Tipi di cucina, dal principale: "pesce", "pizza", "abruzzese". */
    cuisine: text().array().notNull().default(sql`'{}'::text[]`),
    /** Orari giorno per giorno; null se il sito non dice niente su nessun giorno. */
    openingHours: jsonb().$type<OpeningHours>(),
    /** Quello che gli orari per giorno non dicono: contraddizioni tra pagine, stagioni, eccezioni. */
    hoursNote: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("source_locations_source_id_idx").on(t.sourceId)],
);

/** Una singola scansione di un sito: serve per osservabilità e debug. */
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
    // Al massimo un crawl in coda o in corso per sito: due crawl in parallelo sullo stesso
    // sito raddoppierebbero le richieste e si contenderebbero le stesse pagine.
    uniqueIndex("crawl_runs_one_open_per_source")
      .on(t.sourceId)
      .where(sql`${t.status} in ('queued', 'running')`),
  ],
);
