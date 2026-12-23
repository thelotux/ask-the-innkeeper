import { describe, expect, test } from "bun:test";
import {
  type CrawlEnvironment,
  type CrawledPage,
  type CrawlLimits,
  crawlSite,
} from "../../../src/modules/sources/application/crawl-site";
import type {
  FetchedPage,
  PageFetcher,
  RobotsPolicy,
} from "../../../src/modules/sources/application/ports";
import { createCrawlRules } from "../../../src/modules/sources/domain/crawl-rules";

/** A fake site: for each URL, the page's links or a special response. */
type FakePage = { links?: string[]; status?: number; redirectTo?: string; kind?: "pdf" | "other" };

function fakeSite(pages: Record<string, FakePage>): PageFetcher & { requested: string[] } {
  const requested: string[] = [];
  return {
    requested,
    async fetch(url) {
      requested.push(url);
      const page = pages[url];
      if (!page) return response(url, url, 404, "html", []);
      const finalUrl = page.redirectTo ?? url;
      const target = pages[finalUrl] ?? page;
      return response(url, finalUrl, page.status ?? 200, target.kind ?? "html", target.links ?? []);
    },
    async close() {},
  };
}

function response(
  requestedUrl: string,
  finalUrl: string,
  status: number,
  kind: FetchedPage["kind"],
  links: string[],
): FetchedPage {
  return {
    requestedUrl,
    finalUrl,
    status,
    contentType: kind === "pdf" ? "application/pdf" : "text/html",
    kind,
    body: new TextEncoder().encode(finalUrl),
    text: kind === "html" ? `contenuto di ${finalUrl}` : null,
    title: null,
    links,
  };
}

const allowAll: RobotsPolicy = {
  isAllowed: () => true,
  crawlDelayMs: null,
  sitemaps: [],
  unavailableReason: null,
};

function environment(
  fetcher: PageFetcher,
  overrides: Partial<CrawlEnvironment> = {},
): CrawlEnvironment & { sleeps: number[] } {
  const sleeps: number[] = [];
  return {
    sleeps,
    fetcher,
    loadRobots: async () => allowAll,
    loadSitemapUrls: async () => [],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...overrides,
  };
}

const noRules = createCrawlRules({ excludePatterns: [], includePatterns: [] });
const limits: CrawlLimits = { maxPages: 50, maxDepth: 3, minDelayMs: 1000, maxDelayMs: 10_000 };

async function crawl(env: CrawlEnvironment, overrides: Partial<CrawlLimits> = {}) {
  const pages: CrawledPage[] = [];
  const report = await crawlSite({
    rootUrl: "https://x.it",
    rules: noRules,
    limits: { ...limits, ...overrides },
    env,
    onPage: async (page) => {
      pages.push(page);
    },
  });
  return { report, pages };
}

describe("crawlSite", () => {
  test("segue i link interni, una volta sola per URL, e ignora quelli esterni", async () => {
    const site = fakeSite({
      "https://x.it/": {
        links: ["/menu", "/menu#dolci", "https://www.x.it/contatti", "https://instagram.com/x"],
      },
      "https://x.it/menu": { links: ["/"] },
      "https://www.x.it/contatti": {},
    });
    const { report } = await crawl(environment(site));
    expect(report.pageUrls).toEqual([
      "https://x.it/",
      "https://x.it/menu",
      "https://www.x.it/contatti",
    ]);
    expect(report.skipped.offSite).toBe(1);
    expect(site.requested).toHaveLength(3);
  });

  test("rispetta la profondità massima", async () => {
    const site = fakeSite({
      "https://x.it/": { links: ["/a"] },
      "https://x.it/a": { links: ["/b"] },
      "https://x.it/b": { links: ["/c"] },
    });
    const { report } = await crawl(environment(site), { maxDepth: 1 });
    expect(report.pageUrls).toEqual(["https://x.it/", "https://x.it/a"]);
  });

  test("si ferma al limite di pagine e segnala che il crawl è troncato", async () => {
    const links = Array.from({ length: 10 }, (_, i) => `/p${i}`);
    const pages: Record<string, FakePage> = { "https://x.it/": { links } };
    for (const link of links) pages[`https://x.it${link}`] = {};
    const { report } = await crawl(environment(fakeSite(pages)), { maxPages: 3 });
    expect(report.pageUrls).toHaveLength(3);
    expect(report.truncated).toBe(true);
  });

  test("rispetta robots.txt e la pausa richiesta dal sito", async () => {
    const site = fakeSite({
      "https://x.it/": { links: ["/menu", "/privato"] },
      "https://x.it/menu": {},
    });
    const env = environment(site, {
      loadRobots: async () => ({
        ...allowAll,
        isAllowed: (url) => !url.includes("/privato"),
        crawlDelayMs: 3000,
      }),
    });
    const { report } = await crawl(env);
    expect(report.pageUrls).toEqual(["https://x.it/", "https://x.it/menu"]);
    expect(report.skipped.robots).toBe(1);
    expect(env.sleeps).toEqual([3000]);
  });

  test("con robots.txt non leggibile non scarica nulla e lo segnala", async () => {
    const site = fakeSite({ "https://x.it/": {} });
    const env = environment(site, {
      loadRobots: async () => ({ ...allowAll, isAllowed: () => false, unavailableReason: "503" }),
    });
    const { report } = await crawl(env);
    expect(report.robotsUnavailable).toBe("503");
    expect(site.requested).toHaveLength(0);
  });

  test("parte anche dalle pagine della sitemap", async () => {
    const site = fakeSite({ "https://x.it/": {}, "https://x.it/menu-del-giorno": {} });
    const env = environment(site, {
      loadSitemapUrls: async () => ["https://x.it/menu-del-giorno", "https://x.it/blog/post"],
    });
    const pages: CrawledPage[] = [];
    const report = await crawlSite({
      rootUrl: "https://x.it",
      rules: createCrawlRules({ excludePatterns: [], includePatterns: [] }),
      limits,
      env,
      onPage: async (page) => {
        pages.push(page);
      },
    });
    expect(report.pageUrls).toEqual(["https://x.it/", "https://x.it/menu-del-giorno"]);
    expect(report.skipped.rules).toBe(1);
  });

  test("un redirect verso una pagina esclusa o vietata da robots.txt non si salva", async () => {
    const site = fakeSite({
      "https://x.it/": { links: ["/a", "/b"] },
      "https://x.it/a": { redirectTo: "https://x.it/privacy-policy" },
      "https://x.it/b": { redirectTo: "https://x.it/privato" },
    });
    const env = environment(site, {
      loadRobots: async () => ({ ...allowAll, isAllowed: (url) => !url.includes("/privato") }),
    });
    const { report, pages } = await crawl(env);
    expect(pages.map((p) => p.url)).toEqual(["https://x.it/"]);
    expect(report.skipped).toMatchObject({ rules: 1, robots: 1 });
  });

  test("identifica la pagina con l'URL finale dopo un redirect", async () => {
    const site = fakeSite({
      "https://x.it/": { links: ["/vecchio-menu", "/menu"] },
      "https://x.it/vecchio-menu": { redirectTo: "https://x.it/menu" },
      "https://x.it/menu": {},
    });
    const { report, pages } = await crawl(environment(site));
    expect(report.pageUrls).toEqual(["https://x.it/", "https://x.it/menu"]);
    expect(pages.map((p) => p.url)).toEqual(["https://x.it/", "https://x.it/menu"]);
  });

  test("registra gli errori senza fermarsi e consegna anche i PDF", async () => {
    const site = fakeSite({
      "https://x.it/": { links: ["/rotta", "/menu.pdf"] },
      "https://x.it/menu.pdf": { kind: "pdf" },
    });
    const { report, pages } = await crawl(environment(site));
    expect(report.failures).toEqual([
      { url: "https://x.it/rotta", reason: "HTTP 404", status: 404 },
    ]);
    expect(pages.map((p) => p.kind)).toEqual(["html", "pdf"]);
  });

  test("stesso testo, stessa impronta: è ciò che dice se una pagina è cambiata", async () => {
    const site = fakeSite({ "https://x.it/": {} });
    const first = await crawl(environment(site));
    const second = await crawl(environment(site));
    expect(first.pages[0]?.contentHash).toBe(second.pages[0]?.contentHash as string);
  });
});
