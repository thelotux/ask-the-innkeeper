import { z } from "zod";

/**
 * Configurazione letta dalle variabili d'ambiente e validata all'avvio.
 * Se manca qualcosa il processo si ferma subito, invece di fallire alla prima richiesta.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  // API e worker si collegano al pooler Supabase in modalità transaction.
  DATABASE_URL: z.url(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),

  REDIS_URL: z.url(),

  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().positive().default(3000),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Configurazione non valida:\n${issues}`);
  }
  return parsed.data;
}
