import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

export type Db = PostgresJsDatabase;
/** The type of `tx` inside `db.transaction(async (tx) => ...)`. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface Database {
  db: Db;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Postgres connection through the Supabase pooler in transaction mode.
 *
 * - `prepare: false`: the pooler in transaction mode doesn't support prepared statements.
 * - Small pool per process: the pooler shares the real connections among all containers.
 * - No session features (LISTEN/NOTIFY, session advisory locks).
 */
export function createDatabase(options: { url: string; maxConnections: number }): Database {
  const client = postgres(options.url, {
    prepare: false,
    max: options.maxConnections,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => {},
  });

  // TypeScript names in camelCase, columns in snake_case (same setting as drizzle.config.ts).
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
