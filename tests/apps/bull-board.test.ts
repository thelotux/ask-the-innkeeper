/**
 * Dashboard delle code: protetta da basic auth, senza toccare le altre rotte dell'API.
 * Le code puntano al Redis locale (`bun run infra:up`) solo per la chiamata che elenca le code.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import pino from "pino";
import { buildApi } from "../../src/apps/api/app";
import { loadEnv } from "../../src/platform/config/env";

const connection = new IORedis("redis://127.0.0.1:6379", { maxRetriesPerRequest: null });
const queue = new Queue("bull-board-test", { connection });
const credentials = { username: "admin", password: "password-di-prova" };

const app = buildApi({
  logger: pino({ level: "silent" }),
  readinessChecks: {},
  bullBoard: { queues: [queue], ...credentials },
});

afterAll(async () => {
  await app.close();
  // La coda di prova non deve restare in Redis (comparirebbe nella dashboard vera).
  await queue.obliterate({ force: true });
  await queue.close();
  await connection.quit();
});

const basic = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

describe("Bull Board", () => {
  test("senza credenziali risponde 401 e chiede l'autenticazione", async () => {
    const response = await app.inject({ method: "GET", url: "/admin/queues" });
    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toContain("Bull Board");
  });

  test("con credenziali sbagliate risponde 401", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/admin/queues",
      headers: { authorization: basic("admin", "sbagliata") },
    });
    expect(response.statusCode).toBe(401);
  });

  test("con le credenziali giuste mostra la dashboard e le code", async () => {
    const authorization = basic(credentials.username, credentials.password);
    const page = await app.inject({
      method: "GET",
      url: "/admin/queues",
      headers: { authorization },
    });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");

    const api = await app.inject({
      method: "GET",
      url: "/admin/queues/api/queues",
      headers: { authorization },
    });
    expect(api.statusCode).toBe(200);
    expect(JSON.stringify(api.json())).toContain("bull-board-test");
  });

  test("l'autenticazione vale solo per la dashboard: /health resta libero", async () => {
    const response = await app.inject({ method: "GET", url: "/health/live" });
    expect(response.statusCode).toBe(200);
  });
});

describe("configurazione di Bull Board", () => {
  const base = {
    DATABASE_URL: "postgresql://u:p@127.0.0.1:54329/postgres",
    REDIS_URL: "redis://127.0.0.1:6379",
  };

  test("spenta di default", () => {
    expect(loadEnv(base).BULL_BOARD_ENABLED).toBe(false);
  });

  test("accesa richiede utente e password di almeno 12 caratteri", () => {
    expect(() => loadEnv({ ...base, BULL_BOARD_ENABLED: "true" })).toThrow(/BULL_BOARD_USERNAME/);
    expect(() =>
      loadEnv({
        ...base,
        BULL_BOARD_ENABLED: "true",
        BULL_BOARD_USERNAME: "admin",
        BULL_BOARD_PASSWORD: "corta",
      }),
    ).toThrow(/12 caratteri/);
  });

  test("non ammessa in produzione", () => {
    expect(() =>
      loadEnv({
        ...base,
        NODE_ENV: "production",
        BULL_BOARD_ENABLED: "true",
        BULL_BOARD_USERNAME: "admin",
        BULL_BOARD_PASSWORD: "password-lunghissima",
      }),
    ).toThrow(/produzione/);
  });
});
