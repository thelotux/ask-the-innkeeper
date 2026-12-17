import type { HttpGetText } from "../application/ports";

export interface ParsedSitemap {
  /** `index` elenca altre sitemap, `urlset` elenca pagine. */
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
 * Estrae gli URL da una sitemap XML. Bastano le espressioni regolari: il formato è semplice
 * e ci servono solo i `<loc>` (quelli delle immagini, `<image:loc>`, non corrispondono).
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

/** Sitemap dedicate agli articoli (WordPress e plugin SEO): le saltiamo del tutto. */
const ARTICLE_SITEMAP =
  /(post|posts|news|blog|article|articles|category|tag|author)[-_]?sitemap|sitemap[-_](post|news|blog)/i;

export interface SitemapLimits {
  maxSitemaps: number;
  maxUrls: number;
}

/**
 * Segue le sitemap a partire dai candidati (quelli dichiarati in robots.txt, o /sitemap.xml)
 * e restituisce gli URL delle pagine. Le sitemap illeggibili si ignorano: sono un aiuto
 * alla scoperta, non un requisito.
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
