import {
  asksVenueByCuisine,
  mentionedLocations,
  mentionsRestaurant,
  withAskedCuisine,
} from "@modules/sources";
import type { EmbeddingProvider } from "@platform/ai/embeddings";
import type { RerankProvider } from "@platform/ai/rerank";
import type { Db } from "@platform/db/client";
import { diversify } from "../domain/diversify";
import { withoutDuplicates } from "../domain/duplicates";
import { reciprocalRankFusion } from "../domain/rrf";
import {
  activeEmbeddingModel,
  activeLocations,
  activeRestaurantNames,
  type ChunkDetails,
  chunkDetails,
  denseSearch,
  type LocationRow,
  sparseSearch,
} from "../infra/search-queries";

export interface RetrievalDeps {
  db: Db;
  embedder: EmbeddingProvider;
  /** Without a reranker the search stops at the fusion order. */
  reranker?: RerankProvider;
  onWarning?: (message: string, error: unknown) => void;
}

/**
 * - `dense`: vectors only; `sparse`: full-text search only;
 * - `hybrid`: the two fused with RRF; `hybrid-rerank` (default): then the reranker and the cutoff.
 * The first three are used to compare the variants in the evaluation.
 */
export type SearchStrategy = "dense" | "sparse" | "hybrid" | "hybrid-rerank";

export interface SearchOptions {
  /** Chunks returned; 10 is what the LLM receives (decided in M1). */
  topK?: number;
  /** Limits the search to these sites. */
  sourceIds?: readonly string[];
  /**
   * Limits the search to the restaurants with these locations, and to their chunks that belong to
   * those locations or apply to the whole restaurant (see `findMentionedLocations`).
   */
  locationIds?: readonly string[];
  strategy?: SearchStrategy;
  /**
   * Maximum chunks per restaurant, for questions about more than one (see `questionScope`). Without
   * it the best chunks get through whatever site they come from.
   */
  maxPerSource?: number;
  /**
   * Text for the full-text search, if different from the question: the chat adds the keywords and
   * proper nouns from the rewrite. The reranker always uses `query`.
   */
  sparseQuery?: string;
  /**
   * Text for the vector, if different from the question: without the city, when it is already a
   * filter.
   */
  denseQuery?: string;
}

export const SEARCH_DEFAULTS = {
  topK: 10,
  /** Candidates taken from each search before the fusion. */
  candidatesPerSearch: 40,
  /**
   * Candidates given to the reranker: the more there are, the more it costs and the longer it
   * takes.
   */
  rerankCandidates: 20,
  /** Chunks per restaurant sent to the LLM when the question is about more than one. */
  maxPerSource: 3,
  /**
   * With the per-restaurant limit: candidates per restaurant (a few more than `maxPerSource`, so
   * the reranker can choose among them) and candidates overall. More are fetched from the database
   * because duplicates are removed afterwards.
   */
  perSourceFetched: 8,
  perSourceCandidates: 4,
  perSourceRerankCandidates: 32,
  /**
   * After reranking, only chunks with at least this fraction of the top score reach the LLM.
   * Reranker scores vary a lot from question to question (the right chunk can score 0.2 or 0.8), so
   * a fixed threshold would cut correct answers; a relative one doesn't.
   */
  relativeCutoff: 0.5,
  /**
   * If even the best chunk scores below this, the site doesn't have the answer: no chunks.
   * Measured on the evaluation set (2026-12-18): for questions with no answer the best chunk scores
   * 0.008–0.093, for those with an answer at least 0.199. 0.15 sits in between.
   */
  minScore: 0.15,
} as const;

export interface SearchHit extends ChunkDetails {
  /** Position (from 1) in the vector search and in the full-text search; null if absent. */
  denseRank: number | null;
  sparseRank: number | null;
  rrfScore: number;
  /** Reranker score (0–1); null if not used or failed. */
  rerankScore: number | null;
}

export interface SearchResult {
  /** The chunks sent to the LLM, most relevant first. */
  hits: SearchHit[];
  /**
   * Candidates reordered by the reranker but excluded by the cutoff or the per-restaurant limit.
   */
  discarded: SearchHit[];
  /** false if the reranker was expected but failed (the fusion order is used). */
  reranked: boolean;
  timings: { embedMs: number; dbMs: number; rerankMs: number };
}

export class EmbeddingModelMismatchError extends Error {}

/** The text the reranker reads: the same one that was embedded. */
const rerankText = (hit: ChunkDetails) => `${hit.contextHeader}\n\n${hit.content}`;

/**
 * Searches the chunks for a question.
 * The question's vector is computed outside the transaction; the two searches and the loading of
 * the chunks run in a read-only transaction (needed for the HNSW index's `set local` settings,
 * which with the pooler in transaction mode only apply inside a transaction).
 */
export async function search(
  deps: RetrievalDeps,
  query: string,
  options: SearchOptions = {},
): Promise<SearchResult> {
  const strategy = options.strategy ?? "hybrid-rerank";
  const topK = options.topK ?? SEARCH_DEFAULTS.topK;
  const limit = SEARCH_DEFAULTS.candidatesPerSearch;
  const timings = { embedMs: 0, dbMs: 0, rerankMs: 0 };
  const { maxPerSource } = options;
  const filter = {
    limit,
    sourceIds: options.sourceIds,
    locationIds: options.locationIds,
    ...(maxPerSource ? { perSource: SEARCH_DEFAULTS.perSourceFetched } : {}),
  };
  const useDense = strategy !== "sparse";
  const useSparse = strategy !== "dense";

  let vector: number[] | undefined;
  if (useDense) {
    const start = performance.now();
    vector = await deps.embedder.embedQuery(options.denseQuery ?? query);
    timings.embedMs = Math.round(performance.now() - start);
  }

  const dbStart = performance.now();
  const { dense, sparse, details } = await deps.db.transaction(
    async (tx) => {
      let dense: string[] = [];
      if (vector) {
        const active = await activeEmbeddingModel(tx);
        if (!active) return { dense, sparse: [] as string[], details: [] as ChunkDetails[] };
        if (active.provider !== deps.embedder.provider || active.model !== deps.embedder.model) {
          throw new EmbeddingModelMismatchError(
            `L'indice attivo è ${active.provider}/${active.model}, la domanda usa ${deps.embedder.provider}/${deps.embedder.model}`,
          );
        }
        dense = await denseSearch(tx, { vector, ...filter });
      }
      const sparse = useSparse
        ? await sparseSearch(tx, { query: options.sparseQuery ?? query, ...filter })
        : [];
      const ids = [...new Set([...dense, ...sparse])];
      return { dense, sparse, details: await chunkDetails(tx, ids) };
    },
    { accessMode: "read only" },
  );
  timings.dbMs = Math.round(performance.now() - dbStart);

  const byId = new Map(details.map((d) => [d.id, d]));
  const fused = reciprocalRankFusion([dense, sparse].filter((list) => list.length > 0));
  const position = (list: string[], id: string) => {
    const index = list.indexOf(id);
    return index === -1 ? null : index + 1;
  };
  let hits: SearchHit[] = fused.flatMap(({ id, score }) => {
    const detail = byId.get(id);
    if (!detail) return [];
    return [
      {
        ...detail,
        denseRank: position(dense, id),
        sparseRank: position(sparse, id),
        rrfScore: score,
        rerankScore: null,
      },
    ];
  });

  hits = withoutDuplicates(hits);

  let reranked = false;
  if (strategy === "hybrid-rerank" && deps.reranker && hits.length > 0) {
    const candidates = maxPerSource
      ? diversify(hits, {
          maxPerSource: SEARCH_DEFAULTS.perSourceCandidates,
          total: SEARCH_DEFAULTS.perSourceRerankCandidates,
        })
      : hits.slice(0, SEARCH_DEFAULTS.rerankCandidates);
    const start = performance.now();
    try {
      const order = await deps.reranker.rerank(
        query,
        candidates.map(rerankText),
        // With the limit all scores are needed: the top 10 could all come from a single site.
        maxPerSource ? candidates.length : topK,
      );
      hits = order.flatMap(({ index, score }) => {
        const hit = candidates[index];
        return hit ? [{ ...hit, rerankScore: score }] : [];
      });
      reranked = true;
    } catch (error) {
      // Slightly less ordered results are better than no answer: keep the RRF order.
      deps.onWarning?.("rerank non riuscito, uso l'ordine della fusione", error);
    }
    timings.rerankMs = Math.round(performance.now() - start);
  }

  const pick = (list: readonly SearchHit[]) =>
    maxPerSource ? diversify(list, { maxPerSource, total: topK }) : list.slice(0, topK);
  if (!reranked) return { hits: pick(hits), discarded: [], reranked, timings };
  const selected = pick(selectForLlm(hits).selected);
  const discarded = hits.filter((hit) => !selected.includes(hit));
  return { hits: selected, discarded, reranked, timings };
}

/** The cutoff after reranking (see SEARCH_DEFAULTS.relativeCutoff and minScore). */
export function selectForLlm(hits: readonly SearchHit[]): {
  selected: SearchHit[];
  discarded: SearchHit[];
} {
  const best = hits[0]?.rerankScore ?? 0;
  if (best < SEARCH_DEFAULTS.minScore) return { selected: [], discarded: [...hits] };
  const cutoff = best * SEARCH_DEFAULTS.relativeCutoff;
  const keep = (hit: SearchHit) => (hit.rerankScore ?? 0) >= cutoff;
  return { selected: hits.filter(keep), discarded: hits.filter((hit) => !keep(hit)) };
}

/** A location with its card: address, cuisine and hours extracted from the site. */
export type LocationCard = Omit<LocationRow, "aliases">;

const toCard = ({ aliases: _, ...card }: LocationRow): LocationCard => card;

/**
 * The locations a text names, by city ("a Pescara") or by another name ("Stella Polare").
 * Whole-word comparison with the known locations, without a model: it costs one query.
 */
export async function findMentionedLocations(db: Db, text: string): Promise<LocationCard[]> {
  return mentionedLocations(text, await activeLocations(db)).map(toCard);
}

export interface QuestionScope {
  /** The locations named by the question. */
  locations: LocationCard[];
  /**
   * The locations to limit the search to: those named and, when looking for a restaurant by cuisine
   * type, only those that declare it. Empty: search everywhere.
   */
  searchIn: string[];
  /** Whether the question looks for a restaurant by cuisine type (`asksVenueByCuisine`). */
  byCuisine: boolean;
  /**
   * Cities and other names of those locations, to remove from the search text (`withoutPlaces`).
   */
  placeNames: string[];
  /** Limit on chunks per restaurant; absent if the question is about a single one. */
  maxPerSource?: number;
  /**
   * The locations whose cards go to the model: those named, those of the named restaurants,
   * otherwise all of them; only those with the requested cuisine type, if any. This way a question
   * about several restaurants ("di pesce, aperti la domenica") has everyone's hours and cuisine,
   * even if the chunks with that data are not in the top 10.
   */
  cards: LocationCard[];
}

/**
 * Which restaurants and places a question is about. `placesText` is where to look for places, from
 * the preferred text to the fallback. Restaurants are only looked up in the full question, without
 * added proper nouns: "Marinara" alone could just as well be the pizza.
 */
export async function questionScope(
  db: Db,
  question: string,
  placesText: readonly string[] = [question],
): Promise<QuestionScope> {
  const [all, names] = await Promise.all([activeLocations(db), activeRestaurantNames(db)]);
  let locations: LocationRow[] = [];
  for (const text of placesText) {
    if (locations.length === 0) locations = mentionedLocations(text, all);
  }
  const named = new Set(names.filter((name) => mentionsRestaurant(question, name)));
  const isNamed = (l: LocationRow) => named.has(l.restaurantName);
  // A named restaurant that isn't in that city: the city comes from the earlier conversation ("e
  // Taverna 12?" after a question about Chieti), so the restaurant wins.
  if (all.some(isNamed) && locations.length > 0 && !locations.some(isNamed)) locations = [];
  const inPlace = locations.length > 0 ? locations : all;
  const ofNamed = inPlace.filter(isNamed);
  const single = new Set(locations.map((l) => l.sourceId)).size === 1;
  // A named restaurant with no known locations has no cards: the others' cards are not needed.
  const cards = named.size > 0 ? ofNamed : withAskedCuisine(question, inPlace);
  // If an excerpt from a restaurant with another cuisine reaches the model, it ends up in the
  // answer.
  const byCuisine = named.size === 0 && asksVenueByCuisine(question);
  const onlyTheirTexts = byCuisine && cards.length < inPlace.length;
  return {
    locations: locations.map(toCard),
    byCuisine,
    searchIn: (onlyTheirTexts ? cards : locations).map((l) => l.id),
    placeNames: [...new Set(locations.flatMap((l) => [l.city, ...l.aliases]))],
    ...(single || named.size > 0 ? {} : { maxPerSource: SEARCH_DEFAULTS.maxPerSource }),
    cards: cards.map(toCard),
  };
}
