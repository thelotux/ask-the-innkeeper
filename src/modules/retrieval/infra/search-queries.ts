import type { OpeningHours } from "@modules/sources";
import type { Db } from "@platform/db/client";
import { type SQL, sql } from "drizzle-orm";

/**
 * The retrieval queries. `retrieval` owns no tables: it reads in SQL those of the chunks
 * (ingestion), pages (documents) and sites (sources). Filters are always inside the query, never
 * after it: filtering after the top-k would lose results.
 *
 * Always applied: chunk of the page's active version, page not deleted, site active. For vectors
 * also: active embedding index.
 * With locations (the question names a city): only the restaurants that have one of those
 * locations, and of these the chunks of those locations or with no location (valid for the whole
 * restaurant).
 */

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** `(id1, id2, …)` with one parameter per id. */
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
  /** At most this many chunks per site; `limit` then doesn't apply (there are few sites). */
  perSource?: number;
}

/**
 * With `perSource` the nearest chunks are searched in a wider pool and then each site's first ones
 * are kept: counting per site over all chunks would prevent the use of the HNSW index.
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

/** Model of the active embedding index, to check that the question uses the same one. */
export async function activeEmbeddingModel(
  tx: Tx,
): Promise<{ provider: string; model: string } | undefined> {
  const rows = await tx.execute<{ provider: string; model: string }>(
    sql`select provider, model from embedding_indexes where status = 'active' limit 1`,
  );
  return rows[0];
}

/** The chunks closest to the question's vector (cosine distance), nearest first. */
export async function denseSearch(
  tx: Tx,
  input: { vector: readonly number[] } & CandidateLimits & ChunkFilter,
): Promise<string[]> {
  // With filters the HNSW index can find fewer than `limit` rows: the iterative scan keeps
  // searching until it finds them. In relaxed_order the order can be slightly off, so rows are
  // sorted again by distance outside the subquery.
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
 * Italian full-text search. The question's words are joined with OR, not AND: a natural-language
 * question ("quanto costa la pizza fritta?") contains words the text doesn't have ("costa");
 * ts_rank_cd still rewards the chunks that contain more of them, closer together.
 * The Italian dictionary removes the stop words ("che", "la").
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
  /** The chunk's location (e.g. "RIVA9 Pescara"); null if it applies to the whole restaurant. */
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

/** The names of the active restaurants. */
export async function activeRestaurantNames(db: Db): Promise<string[]> {
  const rows = await db.execute<{ name: string }>(
    sql`select restaurant_name as name from sources where status = 'active'`,
  );
  return rows.map((r) => r.name);
}

/** The locations of the active sites: there are few (a handful per restaurant), so all are read. */
export async function activeLocations(db: Db): Promise<LocationRow[]> {
  return db.execute<LocationRow>(sql`
    select l.id, l.source_id as "sourceId", s.restaurant_name as "restaurantName", l.name,
      l.city, l.address, l.aliases, l.cuisine, l.opening_hours as "openingHours",
      l.hours_note as "hoursNote"
    from source_locations l
    join sources s on s.id = l.source_id and s.status = 'active'
    order by l.city, s.restaurant_name, l.name`);
}
