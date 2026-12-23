import { z } from "zod";

/** Optional variable: an empty one (`X=` in a .env file) counts as absent. */
const optionalString = (min: number, message?: string) =>
  z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(min, message).optional(),
  );

/**
 * Configuration read from the environment variables and validated at startup.
 * If something is missing the process stops right away, instead of failing on the first request.
 */
const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

    // API and worker connect to the Supabase pooler in transaction mode.
    DATABASE_URL: z.url(),
    DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),

    REDIS_URL: z.url(),

    API_HOST: z.string().default("127.0.0.1"),
    API_PORT: z.coerce.number().int().positive().default(3000),

    // Temporary admin token for the admin routes, until there is a login (M6).
    // Send it as `Authorization: Bearer <token>`. Without it, admin routes return 401.
    ADMIN_API_TOKEN: optionalString(32, "almeno 32 caratteri"),

    // Queue dashboard (Bull Board) in the API: off by default, protected by basic auth.
    BULL_BOARD_ENABLED: z.stringbool().default(false),
    BULL_BOARD_USERNAME: optionalString(1),
    BULL_BOARD_PASSWORD: optionalString(12, "almeno 12 caratteri"),
  })
  .superRefine((env, ctx) => {
    if (!env.BULL_BOARD_ENABLED) return;
    // Until admin authentication exists (M6), the dashboard stays out of production: it can retry
    // or delete jobs.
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
