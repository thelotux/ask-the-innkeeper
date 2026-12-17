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
 * Una pagina di un sito (o un file collegato, es. un menu in PDF).
 * `activeVersionId` è l'unica versione visibile al retrieval: lo sposta solo `activateVersion`.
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
  // Tipo di ritorno esplicito: documents e document_versions si riferiscono a vicenda
  // e TypeScript non riesce a dedurlo da solo.
  (t): PgTableExtraConfigValue[] => [
    unique("documents_source_url_unique").on(t.sourceId, t.url),
    // Serve alla FK composta di document_versions (document_id, source_id).
    unique("documents_id_source_unique").on(t.id, t.sourceId),
    // La versione attiva deve appartenere a questa pagina.
    foreignKey({
      name: "documents_active_version_fk",
      columns: [t.activeVersionId, t.id],
      foreignColumns: [documentVersions.id, documentVersions.documentId],
    }),
  ],
);

/** Il contenuto di una pagina a un certo crawl. Nasce solo se l'hash del testo pulito cambia. */
export const documentVersions = pgTable(
  "document_versions",
  {
    id: uuid().primaryKey().defaultRandom(),
    documentId: uuid().notNull(),
    sourceId: uuid().notNull(),
    // SET NULL: ripulire lo storico delle scansioni non deve cancellare i contenuti.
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
    // Serve alla FK composta documents (active_version_id, id).
    unique("document_versions_id_document_unique").on(t.id, t.documentId),
    // La versione appartiene a una pagina dello stesso sito: niente combinazioni incoerenti.
    foreignKey({
      name: "document_versions_document_fk",
      columns: [t.documentId, t.sourceId],
      foreignColumns: [documents.id, documents.sourceId],
    }).onDelete("cascade"),
    // Al massimo una versione `active` per pagina.
    uniqueIndex("document_versions_one_active_per_document")
      .on(t.documentId)
      .where(sql`${t.status} = 'active'`),
    check("document_versions_number_positive", sql`${t.versionNumber} > 0`),
    // La riconciliazione cerca le versioni ferme: solo quelle non ancora lavorate.
    index("document_versions_pending_idx")
      .on(t.status, t.createdAt)
      .where(sql`${t.status} in ('fetched', 'processing')`),
  ],
);
