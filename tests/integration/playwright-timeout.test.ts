/** A browser that hangs or dies must not stop the crawl. Real browser, local site. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createPlaywrightFetcher } from "@modules/sources";
import { type Browser, chromium } from "playwright";

let server: Server;
let root: string;
let intermittentRequests = 0;
let crashRequests = 0;

beforeAll(async () => {
  server = createServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    // JavaScript that never ends: reading the page gets no response.
    if (request.url === "/bloccata") {
      response.end("<p>x</p><script>setTimeout(() => { for (;;) {} }, 0)</script>");
    } else if (request.url === "/intermittente" && ++intermittentRequests === 1) {
      response.end("<p>x</p><script>setTimeout(() => { for (;;) {} }, 0)</script>");
    } else if (request.url === "/caduta" && ++crashRequests === 1) {
      // The browser dies while loading the page: only the browsers started by this process.
      Bun.spawnSync(["pkill", "-9", "-P", String(process.pid), "-f", "headless"]);
    } else response.end("<title>Ok</title><p>Menu del giorno</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

test("una pagina bloccata scade, e la successiva si scarica con un browser nuovo", async () => {
  const fetcher = await createPlaywrightFetcher({
    userAgent: "test",
    settleTimeoutMs: 500,
    pageTimeoutMs: 3_000,
  });
  try {
    await expect(fetcher.fetch(`${root}/bloccata`)).rejects.toThrow("nessuna risposta entro 3000");
    expect(await fetcher.fetch(`${root}/menu`)).toMatchObject({ kind: "html", title: "Ok" });
    // Blocked only the first time: the second attempt, with a new browser, succeeds.
    expect(await fetcher.fetch(`${root}/intermittente`)).toMatchObject({ kind: "html" });
    expect(intermittentRequests).toBe(2);
  } finally {
    await fetcher.close();
  }
}, 30_000);

test("se il browser muore a metà pagina se ne apre un altro e si riprova", async () => {
  const fetcher = await createPlaywrightFetcher({ userAgent: "test", settleTimeoutMs: 500 });
  try {
    expect(await fetcher.fetch(`${root}/caduta`)).toMatchObject({ kind: "html", title: "Ok" });
    expect(crashRequests).toBe(2);
    expect(await fetcher.fetch(`${root}/menu`)).toMatchObject({ kind: "html", title: "Ok" });
  } finally {
    await fetcher.close();
  }
}, 30_000);

test("se il browser non parte entro il limite si riprova una volta, poi il crawl fallisce", async () => {
  const never = () => new Promise<Browser>(() => {});
  let launches = 0;
  const fetcher = await createPlaywrightFetcher({
    userAgent: "test",
    settleTimeoutMs: 500,
    launchTimeoutMs: 5_000,
    launch: () => (++launches === 1 ? never() : chromium.launch()),
  });
  try {
    expect(launches).toBe(2);
    expect(await fetcher.fetch(`${root}/menu`)).toMatchObject({ kind: "html", title: "Ok" });
  } finally {
    await fetcher.close();
  }
  const stuck = createPlaywrightFetcher({ userAgent: "test", launchTimeoutMs: 50, launch: never });
  await expect(stuck).rejects.toThrow("avvio del browser: nessuna risposta entro 50");
}, 30_000);
