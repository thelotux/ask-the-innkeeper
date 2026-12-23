import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  type PgTableExtraConfigValue,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { crawlRuns, sources } from "../../sources/infra/schema";

export const versionStatus = pgEnum("document_version_status", [
  "fetched",
  "processing",
  "ready",
  "active",
  "superseded",
  "failed",
]);

/**
 * A page of a site (or a linked file, e.g. a PDF menu).
 * `activeVersionId` is the only version retrieval can see: only `activateVersion` moves it.
 */
export const documents = pgTable(
  "documents",
  {
    id: uuid().primaryKey().defaultRandom(),
    sourceId: uuid()
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    url: text().notNull(),
    title: text(),
    activeVersionId: uuid(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // Explicit return type: documents and document_versions refer to each other and TypeScript can't
  // infer it on its own.
  (t): PgTableExtraConfigValue[] => [
    unique("documents_source_url_unique").on(t.sourceId, t.url),
    // Needed by the composite FK of document_versions (document_id, source_id).
    unique("documents_id_source_unique").on(t.id, t.sourceId),
    // The active version must belong to this page.
    foreignKey({
      name: "documents_active_version_fk",
      columns: [t.activeVersionId, t.id],
      foreignColumns: [documentVersions.id, documentVersions.documentId],
    }),
  ],
);

/** A page's content at a given crawl. Created only when the content hash changes. */
export const documentVersions = pgTable(
  "document_versions",
  {
    id: uuid().primaryKey().defaultRandom(),
    documentId: uuid().notNull(),
    sourceId: uuid().notNull(),
    // SET NULL: clearing the crawl history must not delete the content.
    crawlRunId: uuid().references(() => crawlRuns.id, { onDelete: "set null" }),
    versionNumber: integer().notNull(),
    status: versionStatus().notNull().default("fetched"),
    contentHash: text().notNull(),
    storageKey: text().notNull(),
    contentType: text().notNull(),
    httpStatus: integer().notNull(),
    fetchedAt: timestamp({ withTimezone: true }).notNull(),
    error: text(),
    activatedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique("document_versions_number_unique").on(t.documentId, t.versionNumber),
    // Needed by the composite FK of documents (active_version_id, id).
    unique("document_versions_id_document_unique").on(t.id, t.documentId),
    // The version belongs to a page of the same site: no inconsistent combinations.
    foreignKey({
      name: "document_versions_document_fk",
      columns: [t.documentId, t.sourceId],
      foreignColumns: [documents.id, documents.sourceId],
    }).onDelete("cascade"),
    // At most one `active` version per page.
    uniqueIndex("document_versions_one_active_per_document")
      .on(t.documentId)
      .where(sql`${t.status} = 'active'`),
    check("document_versions_number_positive", sql`${t.versionNumber} > 0`),
    // Reconciliation looks for stalled versions: only the ones not active yet.
    index("document_versions_pending_idx")
      .on(t.status, t.createdAt)
      .where(sql`${t.status} in ('fetched', 'processing', 'ready')`),
  ],
);
