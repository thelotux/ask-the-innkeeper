import type { Db } from "@platform/db/client";
import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import { documents } from "../infra/schema";

/**
 * Marks a site's pages that the crawl no longer found as gone: retrieval stops using them. The
 * content stays, and the page becomes visible again if it comes back.
 *
 * Call it **only after a crawl that completed and was not truncated by the page limit**: otherwise
 * a page that was simply not visited would be mistaken for a removed one.
 * Returns the number of pages marked.
 */
export async function markMissingPages(
  db: Db,
  input: { sourceId: string; seenUrls: readonly string[] },
): Promise<number> {
  // A crawl that finds no pages is almost always an error (site down, blocked), not an empty site:
  // don't delete everything.
  if (input.seenUrls.length === 0) return 0;

  const removed = await db
    .update(documents)
    .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(documents.sourceId, input.sourceId),
        isNull(documents.deletedAt),
        notInArray(documents.url, [...input.seenUrls]),
      ),
    )
    .returning({ id: documents.id });
  return removed.length;
}
