import type { Db } from "@platform/db/client";
import { sql } from "drizzle-orm";
import type { DocumentsDeps } from "./register-version";
import { cleanTextKeyOf } from "./version-files";

/** How many versions to keep per page: enough to go back or see what changed. */
export const VERSIONS_TO_KEEP = 10;

/**
 * Deletes the versions beyond each page's latest `keep`, with their files (original and clean
 * text).
 * Only touches finished versions (`superseded`, `failed`): never the active one or one being
 * processed.
 * Rows first, then files: if deleting the files fails, only orphan files are left, never rows
 * pointing to missing files. Returns the number of versions deleted.
 */
export async function pruneOldVersions(
  deps: Pick<DocumentsDeps, "db" | "storage" | "onWarning">,
  keep: number = VERSIONS_TO_KEEP,
): Promise<number> {
  const deleted = await deleteOldRows(deps.db, keep);
  if (deleted.length > 0) {
    await deps.storage
      .remove(deleted.flatMap((key) => [key, cleanTextKeyOf(key)]))
      .catch((error) => deps.onWarning?.("file di versioni cancellate non rimossi", error));
  }
  return deleted.length;
}

async function deleteOldRows(db: Db, keep: number): Promise<string[]> {
  const rows = await db.execute<{ storage_key: string }>(sql`
    with ranked as (
      select id,
             row_number() over (partition by document_id order by version_number desc) as position
      from document_versions
    )
    delete from document_versions v
    using ranked r
    where v.id = r.id
      and r.position > ${keep}
      and v.status in ('superseded', 'failed')
    returning v.storage_key
  `);
  return rows.map((row) => row.storage_key);
}
