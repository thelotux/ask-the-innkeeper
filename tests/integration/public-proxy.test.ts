/** A crawled site must not lead the crawler to internal services. Real browser, local servers. */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  crawlSite,
  createCrawlRules,
  createHttpTextClient,
  createPlaywrightFetcher,
  loadRobotsPolicy,
  loadSitemapUrls,
  type PublicProxy,
  startPublicProxy,
} from "@modules/sources";

let internal: Server;
let site: Server;
let internalUrl: string;
let siteUrl: string;
let proxy: PublicProxy;
let internalRequests: string[] = [];
let refused: number[] = [];

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};

beforeAll(async () => {
  internal = createServer((request, response) => {
    internalRequests.push(request.url ?? "");
    response.end("segreto");
  });
  const internalPort = await listen(internal);
  internalUrl = `http://127.0.0.1:${internalPort}`;

  site = createServer((request, response) => {
    if (request.url === "/robots.txt") {
      response.end(`User-agent: *\nAllow: /\nSitemap: ${internalUrl}/sitemap`);
    } else if (request.url === "/redirect" || request.url === "/menu.pdf") {
      response.writeHead(302, { location: `${internalUrl}${request.url}` }).end();
    } else {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<title>Trattoria</title><p>Menu del giorno</p>
        <a href="/redirect">Eventi</a><a href="/menu.pdf">Menu</a><a href="/orari">Orari</a>
        <script>
          fetch("${internalUrl}/javascript", { mode: "no-cors" }).catch(() => {});
          fetch("${internalUrl.replace("http", "https")}/tls", { mode: "no-cors" }).catch(() => {});
        </script>`);
    }
  });
  const sitePort = await listen(site);
  siteUrl = `http://127.0.0.1:${sitePort}`;
  // Everything here is on 127.0.0.1: only the site's port plays the part of the public internet.
  proxy = await startPublicProxy({
    isAllowed: (_, port) => {
      if (port !== sitePort) refused.push(port);
      return port === sitePort;
    },
  });
});

beforeEach(() => {
  internalRequests = [];
  refused = [];
});

afterAll(async () => {
  await proxy.close();
  for (const server of [internal, site]) {
    server.closeAllConnections();
    server.close();
  }
});

test("sitemap, redirect, PDF e JavaScript non raggiungono un servizio interno", async () => {
  const network = { userAgent: "test", proxyUrl: proxy.url };
  const http = createHttpTextClient(network);
  const fetcher = await createPlaywrightFetcher({ ...network, settleTimeoutMs: 1_000 });
  try {
    const report = await crawlSite({
      rootUrl: siteUrl,
      rules: createCrawlRules({ excludePatterns: [], includePatterns: [] }),
      limits: { maxPages: 10, maxDepth: 2, minDelayMs: 0, maxDelayMs: 0 },
      env: {
        fetcher,
        loadRobots: (origin) => loadRobotsPolicy(origin, http, "test"),
        loadSitemapUrls: (candidates) => loadSitemapUrls(candidates, http),
        sleep: async () => {},
      },
      onPage: async () => {},
    });
    // The site itself is still crawled.
    expect([...report.pageUrls].sort()).toEqual([`${siteUrl}/`, `${siteUrl}/orari`]);
  } finally {
    await fetcher.close();
  }
  expect(internalRequests).toEqual([]);
  // At least the sitemap, the redirect, the PDF and the two JavaScript requests were tried.
  expect(refused.length).toBeGreaterThanOrEqual(5);
}, 30_000);

test("senza eccezioni il proxy rifiuta gli indirizzi interni, anche dietro un nome", async () => {
  const strict = await startPublicProxy();
  try {
    const get = createHttpTextClient({ userAgent: "test", proxyUrl: strict.url });
    const port = new URL(internalUrl).port;
    expect((await get(`${internalUrl}/x`)).status).toBe(502);
    expect((await get(`http://localhost:${port}/x`)).status).toBe(502);
    await expect(get(`https://localhost:${port}/x`)).rejects.toThrow();
    // An internal robots.txt that can't be read stops the crawl: it doesn't mean "allowed".
    expect(await loadRobotsPolicy(internalUrl, get, "test")).toMatchObject({
      unavailableReason: "robots.txt ha risposto 502",
    });
  } finally {
    await strict.close();
  }
  expect(internalRequests).toEqual([]);
});
