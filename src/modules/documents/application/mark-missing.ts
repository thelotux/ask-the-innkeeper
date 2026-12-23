import type { Db } from "@platform/db/client";
import { and, eq, inArray, isNull, notInArray, type SQL, sql } from "drizzle-orm";
import { documents } from "../infra/schema";

/**
 * Marks a site's pages that the crawl no longer found as gone: retrieval stops using them. The
 * content stays, and the page becomes visible again if it comes back.
 *
 * Call it **only after a crawl that saw the whole site**: completed, not truncated by the page
 * limit and with no page failing for a temporary error. Otherwise a page that was simply not
 * visited, or only linked from the one that failed, would be mistaken for a removed one.
 * Returns the number of pages marked.
 */
export async function markMissingPages(
  db: Db,
  input: { sourceId: string; seenUrls: readonly string[] },
): Promise<number> {
  // A crawl that finds no pages is almost always an error (site down, blocked), not an empty site:
  // don't delete everything.
  if (input.seenUrls.length === 0) return 0;

  return hidePages(db, input.sourceId, notInArray(documents.url, [...input.seenUrls]));
}

/**
 * Marks as gone the pages the site itself says no longer exist (404, 410). Unlike
 * `markMissingPages` it needs no complete crawl. Returns the number of pages marked.
 */
export async function markGonePages(
  db: Db,
  input: { sourceId: string; goneUrls: readonly string[] },
): Promise<number> {
  if (input.goneUrls.length === 0) return 0;
  return hidePages(db, input.sourceId, inArray(documents.url, [...input.goneUrls]));
}

async function hidePages(db: Db, sourceId: string, which: SQL): Promise<number> {
  const removed = await db
    .update(documents)
    .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(documents.sourceId, sourceId), isNull(documents.deletedAt), which))
    .returning({ id: documents.id });
  return removed.length;
}
