import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

export type Db = PostgresJsDatabase;
/** Il tipo di `tx` dentro `db.transaction(async (tx) => ...)`. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface Database {
  db: Db;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Connessione a Postgres tramite il pooler Supabase in modalità transaction.
 *
 * - `prepare: false`: il pooler in transaction mode non supporta i prepared statement.
 * - Pool piccolo per processo: le connessioni reali le condivide il pooler tra tutti i container.
 * - Niente funzionalità di sessione (LISTEN/NOTIFY, advisory lock di sessione).
 */
export function createDatabase(options: { url: string; maxConnections: number }): Database {
  const client = postgres(options.url, {
    prepare: false,
    max: options.maxConnections,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => {},
  });

  // Nomi TypeScript in camelCase, colonne in snake_case (stessa impostazione di drizzle.config.ts).
  const db = drizzle({ client, casing: "snake_case" });

  return {
    db,
    async ping() {
      await db.execute(sql`select 1`);
    },
    async close() {
      await client.end({ timeout: 5 });
    },
  };
}
