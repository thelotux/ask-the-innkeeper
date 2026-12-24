import type { HttpGetText } from "../application/ports";
import { viaProxy } from "./public-proxy";

export interface HttpClientOptions {
  userAgent: string;
  timeoutMs?: number;
  /** Text beyond this size is truncated (huge sitemaps). */
  maxChars?: number;
  /** Proxy for every request (see `startPublicProxy`). */
  proxyUrl?: string;
}

/** HTTP client for robots.txt and sitemaps: a GET with a timeout and a declared user agent. */
export function createHttpTextClient(options: HttpClientOptions): HttpGetText {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxChars = options.maxChars ?? 5_000_000;
  return async (url) => {
    const response = await fetch(url, {
      headers: { "user-agent": options.userAgent },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      ...viaProxy(options.proxyUrl),
    });
    const body = await response.text();
    return { status: response.status, body: body.slice(0, maxChars) };
  };
}
