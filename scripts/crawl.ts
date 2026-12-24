/**
 * Trial crawl: crawls a site with the real rules and saves the pages to a folder, without touching
 * the database or the queues. Shows what the crawler picks up on a real site.
 *
 * Usage: bun run crawl <url> [output folder] [--exclude=regex,...] [--include=regex,...]
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CRAWLER_USER_AGENT,
  CRAWLER_USER_AGENT_TOKEN,
  type CrawledPage,
  crawlSite,
  createCrawlRules,
  createHttpTextClient,
  createPlaywrightFetcher,
  loadRobotsPolicy,
  loadSitemapUrls,
  startPublicProxy,
} from "../src/modules/sources";

const args = process.argv.slice(2);
const option = (name: string) =>
  args
    .find((a) => a.startsWith(`--${name}=`))
    ?.slice(name.length + 3)
    .split(",")
    .filter(Boolean) ?? [];
const [rootUrl, outputArg] = args.filter((a) => !a.startsWith("--"));
if (!rootUrl) {
  console.error("Uso: bun run crawl <url> [cartella di output] [--exclude=...] [--include=...]");
  process.exit(1);
}

const outputDir = outputArg ?? join("crawl-output", new URL(rootUrl).hostname);
await mkdir(outputDir, { recursive: true });

/** Readable file name for a page: the URL path with its separators replaced. */
function fileName(page: CrawledPage, index: number): string {
  const url = new URL(page.url);
  const slug = `${url.pathname}${url.search}`
    .replace(/[^a-zA-Z0-9.-]+/g, "_")
    .replace(/^_|_$/g, "");
  const ext = page.kind === "pdf" ? ".pdf" : ".html";
  const name = slug || "home";
  return `${String(index).padStart(2, "0")}-${name.endsWith(ext) ? name : `${name}${ext}`}`;
}

const proxy = await startPublicProxy();
const network = { userAgent: CRAWLER_USER_AGENT, proxyUrl: proxy.url };
const http = createHttpTextClient(network);
const fetcher = await createPlaywrightFetcher(network);
const started = Date.now();
const rows: string[] = [];

try {
  const report = await crawlSite({
    rootUrl,
    rules: createCrawlRules({
      excludePatterns: option("exclude"),
      includePatterns: option("include"),
    }),
    env: {
      fetcher,
      loadRobots: (origin) => loadRobotsPolicy(origin, http, CRAWLER_USER_AGENT_TOKEN),
      loadSitemapUrls: (candidates) => loadSitemapUrls(candidates, http),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    onPage: async (page) => {
      const name = fileName(page, rows.length + 1);
      await writeFile(join(outputDir, name), page.body);
      const kb = (page.body.length / 1024).toFixed(0).padStart(5);
      const line = `${page.kind.padEnd(4)} ${kb} KB  prof.${page.depth}  ${page.url}  ${page.title ?? ""}`;
      rows.push(line);
      console.log(line);
    },
  });

  const summary = [
    "",
    `Pagine salvate: ${report.pageUrls.length} in ${((Date.now() - started) / 1000).toFixed(0)} s`,
    `Saltate: robots ${report.skipped.robots}, regole ${report.skipped.rules}, ` +
      `altri siti ${report.skipped.offSite}, non pagine ${report.skipped.notAPage}`,
    `Troncato dal limite di pagine: ${report.truncated ? "sì" : "no"}`,
    ...(report.robotsUnavailable ? [`robots.txt non leggibile: ${report.robotsUnavailable}`] : []),
    ...(report.failures.length
      ? ["Errori:", ...report.failures.map((f) => `  ${f.url} → ${f.reason}`)]
      : []),
    `File in: ${outputDir}`,
  ];
  console.log(summary.join("\n"));
  await writeFile(join(outputDir, "_report.txt"), [...rows, ...summary].join("\n"));
} finally {
  await fetcher.close();
  await proxy.close();
}
