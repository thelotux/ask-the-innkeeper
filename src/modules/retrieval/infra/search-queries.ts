import type { OpeningHours } from "@modules/sources";
import type { Db } from "@platform/db/client";
import { type SQL, sql } from "drizzle-orm";

/**
 * Le query del retrieval. `retrieval` non possiede tabelle: legge in SQL quelle dei chunk
 * (ingestion), delle pagine (documents) e dei siti (sources). I filtri stanno sempre dentro
 * la query, mai dopo: filtrare dopo i top-k farebbe perdere risultati.
 *
 * Sempre applicati: chunk della versione attiva della pagina, pagina non eliminata,
 * sito attivo. Per i vettori anche: indice di embedding attivo.
 * Con delle sedi (la domanda nomina una città): solo i ristoranti che hanno una di quelle
 * sedi, e di questi i chunk di quelle sedi o senza sede (validi per tutto il ristorante).
 */

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** `(id1, id2, …)` con un parametro per id. */
const uuidList = (ids: readonly string[]): SQL =>
  sql`(${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;

export interface ChunkFilter {
  sourceIds?: readonly string[];
  locationIds?: readonly string[];
}

export interface CandidateLimits {
  limit: number;
  /** Al massimo tanti chunk per sito; `limit` allora non si applica (i siti sono pochi). */
  perSource?: number;
}

/**
 * Con `perSource` i più vicini si cercano in un gruppo più largo e poi si tengono i primi di
 * ogni sito: contare per sito su tutti i chunk impedirebbe di usare l'indice HNSW.
 */
const PER_SOURCE_POOL = 200;

function visibleChunk(filter: ChunkFilter): SQL {
  const { sourceIds, locationIds } = filter;
  const bySource =
    sourceIds && sourceIds.length > 0 ? sql`and c.source_id in ${uuidList(sourceIds)}` : sql``;
  const byLocation =
    locationIds && locationIds.length > 0
      ? sql`and c.source_id in (
            select l.source_id from source_locations l where l.id in ${uuidList(locationIds)})
          and (c.location_id is null or c.location_id in ${uuidList(locationIds)})`
      : sql``;
  return sql`
    join documents d on d.id = c.document_id
      and d.active_version_id = c.version_id
      and d.deleted_at is null
    join sources s on s.id = c.source_id and s.status = 'active'
    where true ${bySource} ${byLocation}`;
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
  input: { vector: readonly number[] } & CandidateLimits & ChunkFilter,
): Promise<string[]> {
  // Con i filtri l'indice HNSW può trovare meno di `limit` righe: la scansione iterativa
  // continua a cercare finché non le trova. In relaxed_order l'ordine può essere un po'
  // impreciso, quindi si riordina per distanza fuori dalla sottoquery.
  await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`);
  await tx.execute(sql`set local hnsw.ef_search = 100`);
  const vector = JSON.stringify(input.vector);
  const rows = await tx.execute<{ id: string }>(sql`
    select id from (
      select id, distance, row_number() over (partition by source_id order by distance) as n
      from (
      select c.id, c.source_id, e.embedding <=> ${vector}::vector as distance
      from chunk_embeddings e
      join embedding_indexes i on i.id = e.embedding_index_id and i.status = 'active'
      join chunks c on c.id = e.chunk_id
      ${visibleChunk(input)}
      order by distance
      limit ${input.perSource ? PER_SOURCE_POOL : input.limit}
      ) nearest
    ) found
    ${input.perSource ? sql`where n <= ${input.perSource}` : sql``}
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
  input: { query: string } & CandidateLimits & ChunkFilter,
): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    with q as (
      select replace(plainto_tsquery('italian', ${input.query})::text, ' & ', ' | ')::tsquery as tsq
    ), found as (
    select c.id, ts_rank_cd(c.search_text, q.tsq) as score,
      row_number() over (
        partition by c.source_id order by ts_rank_cd(c.search_text, q.tsq) desc, c.id) as n
    from q, chunks c
    ${visibleChunk(input)}
      and numnode(q.tsq) > 0
      and c.search_text @@ q.tsq
    )
    select id from found
    ${input.perSource ? sql`where n <= ${input.perSource}` : sql``}
    order by score desc, id
    ${input.perSource ? sql`` : sql`limit ${input.limit}`}`);
  return rows.map((r) => r.id);
}

export type ChunkDetails = {
  id: string;
  sourceId: string;
  restaurantName: string;
  url: string;
  /** La sede del chunk (es. "RIVA9 Pescara"); null se vale per tutto il ristorante. */
  locationName: string | null;
  heading: string | null;
  contextHeader: string;
  content: string;
};

export async function chunkDetails(tx: Tx, ids: readonly string[]): Promise<ChunkDetails[]> {
  if (ids.length === 0) return [];
  return tx.execute<ChunkDetails>(sql`
    select c.id, c.source_id as "sourceId", s.restaurant_name as "restaurantName", d.url,
      l.name as "locationName", c.heading, c.context_header as "contextHeader", c.content
    from chunks c
    join documents d on d.id = c.document_id
    join sources s on s.id = c.source_id
    left join source_locations l on l.id = c.location_id
    where c.id in ${uuidList(ids)}`);
}

export type LocationRow = {
  id: string;
  sourceId: string;
  restaurantName: string;
  name: string;
  city: string;
  address: string | null;
  aliases: string[];
  cuisine: string[];
  openingHours: OpeningHours | null;
  hoursNote: string | null;
};

/** I nomi dei ristoranti attivi. */
export async function activeRestaurantNames(db: Db): Promise<string[]> {
  const rows = await db.execute<{ name: string }>(
    sql`select restaurant_name as name from sources where status = 'active'`,
  );
  return rows.map((r) => r.name);
}

/** Le sedi dei siti attivi: sono poche (una manciata per ristorante), si leggono tutte. */
export async function activeLocations(db: Db): Promise<LocationRow[]> {
  return db.execute<LocationRow>(sql`
    select l.id, l.source_id as "sourceId", s.restaurant_name as "restaurantName", l.name,
      l.city, l.address, l.aliases, l.cuisine, l.opening_hours as "openingHours",
      l.hours_note as "hoursNote"
    from source_locations l
    join sources s on s.id = l.source_id and s.status = 'active'
    order by l.city, s.restaurant_name, l.name`);
}
