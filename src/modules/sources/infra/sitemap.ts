import type { HttpGetText } from "../application/ports";

export interface ParsedSitemap {
  /** `index` lists other sitemaps, `urlset` lists pages. */
  kind: "index" | "urlset";
  locs: string[];
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

/**
 * Extracts the URLs from an XML sitemap. Regular expressions are enough: the format is simple and
 * we only need the `<loc>` tags (the image ones, `<image:loc>`, don't match).
 */
export function parseSitemap(xml: string): ParsedSitemap {
  const kind = /<sitemapindex[\s>]/i.test(xml) ? "index" : "urlset";
  const locs: string[] = [];
  const pattern = /<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi;
  for (const match of xml.matchAll(pattern)) {
    const raw = match[1];
    if (raw) locs.push(raw.replace(/&(amp|lt|gt|quot|apos);/g, (e) => ENTITIES[e] ?? e));
  }
  return { kind, locs };
}

/** Sitemaps dedicated to articles (WordPress and SEO plugins): skip them entirely. */
const ARTICLE_SITEMAP =
  /(post|posts|news|blog|article|articles|category|tag|author)[-_]?sitemap|sitemap[-_](post|news|blog)/i;

export interface SitemapLimits {
  maxSitemaps: number;
  maxUrls: number;
}

/**
 * Follows the sitemaps starting from the candidates (those declared in robots.txt, or /sitemap.xml)
 * and returns the page URLs. Unreadable sitemaps are ignored: they help discovery but are not
 * required.
 */
export async function loadSitemapUrls(
  candidates: readonly string[],
  httpGet: HttpGetText,
  limits: SitemapLimits = { maxSitemaps: 10, maxUrls: 500 },
): Promise<string[]> {
  const queue = [...candidates];
  const visited = new Set<string>();
  const urls: string[] = [];

  while (queue.length > 0 && visited.size < limits.maxSitemaps && urls.length < limits.maxUrls) {
    const sitemapUrl = queue.shift();
    if (!sitemapUrl || visited.has(sitemapUrl)) continue;
    visited.add(sitemapUrl);
    if (ARTICLE_SITEMAP.test(sitemapUrl) || sitemapUrl.endsWith(".gz")) continue;

    let xml: string;
    try {
      const response = await httpGet(sitemapUrl);
      if (response.status !== 200) continue;
      xml = response.body;
    } catch {
      continue;
    }

    const sitemap = parseSitemap(xml);
    if (sitemap.kind === "index") {
      queue.push(...sitemap.locs);
    } else {
      urls.push(...sitemap.locs.slice(0, limits.maxUrls - urls.length));
    }
  }
  return urls;
}
