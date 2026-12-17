import { z } from "zod";

/**
 * Configurazione letta dalle variabili d'ambiente e validata all'avvio.
 * Se manca qualcosa il processo si ferma subito, invece di fallire alla prima richiesta.
 */
const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

    // API e worker si collegano al pooler Supabase in modalità transaction.
    DATABASE_URL: z.url(),
    DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),

    REDIS_URL: z.url(),

    API_HOST: z.string().default("127.0.0.1"),
    API_PORT: z.coerce.number().int().positive().default(3000),

    // Dashboard delle code (Bull Board) nell'API: spenta di default, protetta da basic auth.
    BULL_BOARD_ENABLED: z.stringbool().default(false),
    BULL_BOARD_USERNAME: z.string().min(1).optional(),
    BULL_BOARD_PASSWORD: z.string().min(12, "almeno 12 caratteri").optional(),
  })
  .superRefine((env, ctx) => {
    if (!env.BULL_BOARD_ENABLED) return;
    // Finché non c'è l'autenticazione degli admin (M6), la dashboard resta fuori dalla produzione:
    // permette di rilanciare o cancellare job.
    if (env.NODE_ENV === "production") {
      ctx.addIssue({
        code: "custom",
        path: ["BULL_BOARD_ENABLED"],
        message: "la dashboard delle code non è ammessa in produzione",
      });
    }
    for (const key of ["BULL_BOARD_USERNAME", "BULL_BOARD_PASSWORD"] as const) {
      if (!env[key]) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "obbligatoria con BULL_BOARD_ENABLED",
        });
      }
    }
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
