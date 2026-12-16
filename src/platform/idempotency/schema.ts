import { integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Richieste ripetute con lo stesso header `Idempotency-Key` (doppio click, retry del client):
 * la seconda riceve la risposta salvata della prima invece di rifare l'operazione.
 * `userId` non ha FK: platform/ non conosce le tabelle dei moduli.
 */
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    scope: text().notNull(),
    key: text().notNull(),
    userId: uuid(),
    requestHash: text().notNull(),
    responseStatus: integer(),
    responseBody: jsonb(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.key] })],
);
