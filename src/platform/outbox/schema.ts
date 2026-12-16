import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Transactional outbox: un modulo scrive l'evento nella stessa transazione dei suoi dati;
 * il relay nel worker lo pubblica su BullMQ e valorizza `publishedAt`.
 */
export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: uuid().primaryKey().defaultRandom(),
    eventType: text().notNull(),
    payload: jsonb().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp({ withTimezone: true }),
    attempts: integer().notNull().default(0),
    lastError: text(),
  },
  // Il relay legge solo gli eventi non pubblicati, in ordine di creazione.
  (t) => [
    index("outbox_events_unpublished_idx").on(t.createdAt).where(sql`${t.publishedAt} is null`),
  ],
);
