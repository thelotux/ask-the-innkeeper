import type { HttpGetText } from "../application/ports";

export interface HttpClientOptions {
  userAgent: string;
  timeoutMs?: number;
  /** Oltre questa dimensione il testo viene troncato (sitemap enormi). */
  maxChars?: number;
}

/** Client HTTP per robots.txt e sitemap: un GET con timeout e user-agent dichiarato. */
export function createHttpTextClient(options: HttpClientOptions): HttpGetText {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxChars = options.maxChars ?? 5_000_000;
  return async (url) => {
    const response = await fetch(url, {
      headers: { "user-agent": options.userAgent },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.text();
    return { status: response.status, body: body.slice(0, maxChars) };
  };
}
