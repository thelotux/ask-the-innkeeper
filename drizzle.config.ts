import { defineConfig } from "drizzle-kit";

/**
 * Migrazioni generate da drizzle-kit a partire dagli schemi dei moduli.
 * Usano la connessione DIRETTA a Postgres, non il pooler: eseguono DDL e possono
 * aver bisogno di funzionalità di sessione.
 * Ogni migrazione generata va riletta prima di applicarla.
 */
const url = process.env.DATABASE_DIRECT_URL;
if (!url) {
  throw new Error("DATABASE_DIRECT_URL non impostata (vedi .env.example)");
}

export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/modules/*/infra/schema.ts", "./src/platform/*/schema.ts"],
  out: "./drizzle",
  casing: "snake_case",
  dbCredentials: { url },
  strict: true,
  verbose: true,
});
