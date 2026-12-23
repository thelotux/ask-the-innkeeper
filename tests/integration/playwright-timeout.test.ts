/** A page that blocks the browser must not hang the crawl. Real browser, local site. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createPlaywrightFetcher } from "@modules/sources";

let server: Server;
let root: string;
let intermittentRequests = 0;

beforeAll(async () => {
  server = createServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    // JavaScript that never ends: reading the page gets no response.
    if (request.url === "/bloccata") {
      response.end("<p>x</p><script>setTimeout(() => { for (;;) {} }, 0)</script>");
    } else if (request.url === "/intermittente" && ++intermittentRequests === 1) {
      response.end("<p>x</p><script>setTimeout(() => { for (;;) {} }, 0)</script>");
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
