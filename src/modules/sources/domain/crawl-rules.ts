/**
 * Exclusions that apply to every site: regular expressions on the URL path, in lower case.
 * We want information about the restaurant, not blogs, archives or technical areas.
 * A site can re-enable a section with `includePatterns` (e.g. hours published under /news).
 */
export const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
  // blogs and articles, also under a language prefix (/en/blog)
  "/(blog|news|notizie|articoli|magazine|press|stampa)(/|$)",
  // CMS archives
  "/(tag|tags|category|categoria|categorie|author|autore)/",
  "/page/\\d+(/|$)",
  // dates in the path, typical of articles: /2024/05/... Not in WordPress uploads
  // (/wp-content/uploads/2025/03/menu.pdf): there year and month are the file's folder.
  "^(?!/wp-content/uploads/).*/(19|20)\\d{2}/\\d{1,2}(/|$)",
  // legal pages: cookies, privacy, terms and conditions. They are long, the same on every site, and
  // ended up among the excerpts for practical questions ("che orari fate?").
  "/[^/]*(cookie|privacy|gdpr|informativa|note-legali|legal|termini-e-condizioni|terms|condizioni-d-?uso|condizioni-generali)[^/]*(/|$)",
  // technical or e-commerce areas
  "/(wp-admin|wp-json|wp-login\\.php|feed|cart|carrello|checkout|account|login)(/|$)",
];

/** Files with no useful text (without OCR) or that are not pages. */
const SKIPPED_EXTENSION =
  /\.(jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|mp4|mov|avi|webm|mp3|wav|zip|rar|7z|gz|tar|css|js|json|xml|ics|docx?|xlsx?|pptx?)$/;

export type SkipReason = "extension" | "excluded";

export interface CrawlRules {
  /** `null` if the URL should be downloaded, otherwise the reason it is skipped. */
  skipReason(url: string): SkipReason | null;
}

export interface SiteCrawlPatterns {
  excludePatterns: readonly string[];
  includePatterns: readonly string[];
}

function compile(patterns: readonly string[]): RegExp[] {
  return patterns.map((pattern) => {
    try {
      return new RegExp(pattern, "i");
    } catch {
      throw new Error(`Espressione regolare non valida nelle regole di crawl: ${pattern}`);
    }
  });
}

/** A site's rules: default exclusions + the site's exclusions; inclusions win. */
export function createCrawlRules(site: SiteCrawlPatterns): CrawlRules {
  const exclude = compile([...DEFAULT_EXCLUDE_PATTERNS, ...site.excludePatterns]);
  const include = compile(site.includePatterns);

  return {
    skipReason(url) {
      const path = new URL(url).pathname.toLowerCase();
      if (SKIPPED_EXTENSION.test(path)) return "extension";
      if (include.some((re) => re.test(path))) return null;
      if (exclude.some((re) => re.test(path))) return "excluded";
      return null;
    },
  };
}

/** Checks the rules entered by an admin before saving them. */
export function validatePatterns(patterns: readonly string[]): void {
  compile(patterns);
}
