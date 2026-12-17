import type { Db } from "@platform/db/client";
import { type SQL, sql } from "drizzle-orm";

/**
 * Le query del retrieval. `retrieval` non possiede tabelle: legge in SQL quelle dei chunk
 * (ingestion), delle pagine (documents) e dei siti (sources). I filtri stanno sempre dentro
 * la query, mai dopo: filtrare dopo i top-k farebbe perdere risultati.
 *
 * Sempre applicati: chunk della versione attiva della pagina, pagina non eliminata,
 * sito attivo. Per i vettori anche: indice di embedding attivo.
 */

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** `(id1, id2, …)` con un parametro per id. */
const uuidList = (ids: readonly string[]): SQL =>
  sql`(${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;

function visibleChunk(sourceIds: readonly string[] | undefined): SQL {
  const bySource =
    sourceIds && sourceIds.length > 0 ? sql`and c.source_id in ${uuidList(sourceIds)}` : sql``;
  return sql`
    join documents d on d.id = c.document_id
      and d.active_version_id = c.version_id
      and d.deleted_at is null
    join sources s on s.id = c.source_id and s.status = 'active'
    where true ${bySource}`;
}

/** Modello dell'indice di embedding attivo, per controllare che la domanda usi lo stesso. */
export async function activeEmbeddingModel(
  tx: Tx,
): Promise<{ provider: string; model: string } | undefined> {
  const rows = await tx.execute<{ provider: string; model: string }>(
    sql`select provider, model from embedding_indexes where status = 'active' limit 1`,
  );
  return rows[0];
}

/** I chunk più vicini al vettore della domanda (distanza coseno), dal più vicino. */
export async function denseSearch(
  tx: Tx,
  input: { vector: readonly number[]; limit: number; sourceIds?: readonly string[] },
): Promise<string[]> {
  // Con i filtri l'indice HNSW può trovare meno di `limit` righe: la scansione iterativa
  // continua a cercare finché non le trova. In relaxed_order l'ordine può essere un po'
  // impreciso, quindi si riordina per distanza fuori dalla sottoquery.
  await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`);
  await tx.execute(sql`set local hnsw.ef_search = 100`);
  const vector = JSON.stringify(input.vector);
  const rows = await tx.execute<{ id: string }>(sql`
    select id from (
      select c.id, e.embedding <=> ${vector}::vector as distance
      from chunk_embeddings e
      join embedding_indexes i on i.id = e.embedding_index_id and i.status = 'active'
      join chunks c on c.id = e.chunk_id
      ${visibleChunk(input.sourceIds)}
      order by distance
      limit ${input.limit}
    ) found
    order by distance`);
  return rows.map((r) => r.id);
}

/**
 * Ricerca testuale in italiano. Le parole della domanda sono in OR, non in AND: una domanda
 * in linguaggio naturale ("quanto costa la pizza fritta?") contiene parole che il testo non
 * ha ("costa"); ts_rank_cd premia comunque i chunk che ne contengono di più e più vicine.
 * Le parole vuote ("che", "la") le toglie il dizionario italiano.
 */
export async function sparseSearch(
  tx: Tx,
  input: { query: string; limit: number; sourceIds?: readonly string[] },
): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    with q as (
      select replace(plainto_tsquery('italian', ${input.query})::text, ' & ', ' | ')::tsquery as tsq
    )
    select c.id
    from q, chunks c
    ${visibleChunk(input.sourceIds)}
      and numnode(q.tsq) > 0
      and c.search_text @@ q.tsq
    order by ts_rank_cd(c.search_text, q.tsq) desc, c.id
    limit ${input.limit}`);
  return rows.map((r) => r.id);
}

export type ChunkDetails = {
  id: string;
  sourceId: string;
  restaurantName: string;
  url: string;
  heading: string | null;
  contextHeader: string;
  content: string;
};

export async function chunkDetails(tx: Tx, ids: readonly string[]): Promise<ChunkDetails[]> {
  if (ids.length === 0) return [];
  return tx.execute<ChunkDetails>(sql`
    select c.id, c.source_id as "sourceId", s.restaurant_name as "restaurantName", d.url,
      c.heading, c.context_header as "contextHeader", c.content
    from chunks c
    join documents d on d.id = c.document_id
    join sources s on s.id = c.source_id
    where c.id in ${uuidList(ids)}`);
}
