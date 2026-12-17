import type { Db } from "@platform/db/client";
import { sql } from "drizzle-orm";
import type { DocumentsDeps } from "./register-version";
import { cleanTextKeyOf } from "./version-files";

/** Quante versioni tenere per pagina: abbastanza per tornare indietro o capire cosa è cambiato. */
export const VERSIONS_TO_KEEP = 10;

/**
 * Cancella le versioni oltre le ultime `keep` di ogni pagina, con i loro file (originale e
 * testo pulito).
 * Tocca solo versioni concluse (`superseded`, `failed`): mai quella attiva né una in elaborazione.
 * Prima le righe, poi i file: se la cancellazione dei file fallisce restano solo file orfani,
 * mai righe che puntano a file inesistenti. Restituisce il numero di versioni cancellate.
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
