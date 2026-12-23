/** Parameters that identify the campaign a visit came from, not the page: remove them. */
const TRACKING_PARAM = /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_ga|_gl)$/i;

/**
 * Canonical form of a URL, so that the same address written in different ways (fragment, tracking
 * parameters, trailing slash, parameter order) is a single page.
 * Returns `null` for URLs that are invalid or not http(s) (mailto:, tel:, javascript:, …).
 */
export function normalizeUrl(input: string, base?: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  url.hash = "";
  url.username = "";
  url.password = "";
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "");
  }
  return url.toString();
}

/** The site a URL belongs to: the host without `www.`, so `www.x.it` and `x.it` match. */
export function siteKey(url: string): string {
  return new URL(url).hostname.replace(/^www\./, "");
}

export function isSameSite(url: string, rootUrl: string): boolean {
  return siteKey(url) === siteKey(rootUrl);
}
