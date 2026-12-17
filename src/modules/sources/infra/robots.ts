import robotsParser from "robots-parser";
import type { HttpGetText, RobotsPolicy } from "../application/ports";

function disallowAll(reason: string): RobotsPolicy {
  return { isAllowed: () => false, crawlDelayMs: null, sitemaps: [], unavailableReason: reason };
}

/**
 * Legge robots.txt di un'origine (es. https://www.ristorante.it), secondo RFC 9309:
 * - 4xx (file assente): tutto permesso;
 * - 5xx o errore di rete: tutto vietato, perché non sappiamo cosa il sito ci consente.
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
    // `undefined` significa "URL di un'altra origine": qui chiediamo sempre per la stessa.
    isAllowed: (url) => robot.isAllowed(url, userAgentToken) ?? true,
    crawlDelayMs: crawlDelay === undefined ? null : crawlDelay * 1000,
    sitemaps: robot.getSitemaps(),
    unavailableReason: null,
  };
}
