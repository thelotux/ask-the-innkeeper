import { describe, expect, test } from "bun:test";
import { loadEnv } from "@platform/config/env";

const valid = {
  DATABASE_URL: "postgresql://u:p@127.0.0.1:54329/postgres",
  REDIS_URL: "redis://127.0.0.1:6379",
};

describe("loadEnv", () => {
  test("applica i default e converte i numeri", () => {
    const env = loadEnv({ ...valid, API_PORT: "4000" });
    expect(env.API_PORT).toBe(4000);
    expect(env.DATABASE_POOL_MAX).toBe(5);
    expect(env.NODE_ENV).toBe("development");
  });

  test("si ferma con un messaggio chiaro se manca una variabile", () => {
    expect(() => loadEnv({ REDIS_URL: valid.REDIS_URL })).toThrow(/DATABASE_URL/);
  });

  test("rifiuta valori non validi", () => {
    expect(() => loadEnv({ ...valid, LOG_LEVEL: "verbose" })).toThrow(/LOG_LEVEL/);
  });

  test("token admin: facoltativo, vuoto conta come assente, almeno 32 caratteri", () => {
    expect(loadEnv(valid).ADMIN_API_TOKEN).toBeUndefined();
    expect(loadEnv({ ...valid, ADMIN_API_TOKEN: "" }).ADMIN_API_TOKEN).toBeUndefined();
    expect(() => loadEnv({ ...valid, ADMIN_API_TOKEN: "corto" })).toThrow(/32 caratteri/);
  });
});
