import robotsParser from "robots-parser";
import type { HttpGetText, RobotsPolicy } from "../application/ports";

function disallowAll(reason: string): RobotsPolicy {
  return { isAllowed: () => false, crawlDelayMs: null, sitemaps: [], unavailableReason: reason };
}

/**
 * Reads an origin's robots.txt (e.g. https://www.ristorante.it), following RFC 9309:
 * - 4xx (no file): everything is allowed;
 * - 5xx or a network error: everything is disallowed, because we don't know what the site permits.
 */
export async function loadRobotsPolicy(
  origin: string,
  httpGet: HttpGetText,
  userAgentToken: string,
): Promise<RobotsPolicy> {
  const robotsUrl = new URL("/robots.txt", origin).toString();
  let response: Awaited<ReturnType<HttpGetText>>;
  try {
    response = await httpGet(robotsUrl);
  } catch (error) {
    return disallowAll(`robots.txt non raggiungibile: ${(error as Error).message}`);
  }
  if (response.status >= 500) return disallowAll(`robots.txt ha risposto ${response.status}`);
  if (response.status >= 400) {
    return { isAllowed: () => true, crawlDelayMs: null, sitemaps: [], unavailableReason: null };
  }

  const robot = robotsParser(robotsUrl, response.body);
  const crawlDelay = robot.getCrawlDelay(userAgentToken);
  return {
    // `undefined` means "URL from another origin": here we always ask about the same one.
    isAllowed: (url) => robot.isAllowed(url, userAgentToken) ?? true,
    crawlDelayMs: crawlDelay === undefined ? null : crawlDelay * 1000,
    sitemaps: robot.getSitemaps(),
    unavailableReason: null,
  };
}
