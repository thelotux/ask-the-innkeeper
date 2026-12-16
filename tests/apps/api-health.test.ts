import { describe, expect, test } from "bun:test";
import pino from "pino";
import { buildApi } from "../../src/apps/api/app";

const logger = pino({ level: "silent" });

describe("health check dell'API", () => {
  test("live risponde senza toccare le dipendenze", async () => {
    const app = buildApi({
      logger,
      readinessChecks: {
        database: async () => {
          throw new Error("non deve essere chiamato");
        },
      },
    });
    const response = await app.inject({ method: "GET", url: "/health/live" });
    expect(response.statusCode).toBe(200);
  });

  test("ready è 200 se tutte le dipendenze rispondono", async () => {
    const app = buildApi({
      logger,
      readinessChecks: { database: async () => {}, redis: async () => {} },
    });
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok", checks: { database: "ok", redis: "ok" } });
  });

  test("ready è 503 se una dipendenza resta appesa oltre il timeout", async () => {
    const app = buildApi({
      logger,
      readinessTimeoutMs: 50,
      readinessChecks: {
        database: async () => {},
        // Come ioredis con Redis spento: la promise non si risolve mai.
        redis: () => new Promise(() => {}),
      },
    });
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    expect(response.statusCode).toBe(503);
    expect(response.json().checks).toEqual({ database: "ok", redis: "error" });
  });

  test("ready è 503 e indica quale dipendenza non risponde", async () => {
    const app = buildApi({
      logger,
      readinessChecks: {
        database: async () => {},
        redis: async () => {
          throw new Error("connessione rifiutata");
        },
      },
    });
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      status: "error",
      checks: { database: "ok", redis: "error" },
    });
  });
});
