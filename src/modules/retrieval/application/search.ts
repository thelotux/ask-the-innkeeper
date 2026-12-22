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
  /** Senza reranker la ricerca si ferma all'ordine della fusione. */
  reranker?: RerankProvider;
  onWarning?: (message: string, error: unknown) => void;
}

/**
 * - `dense`: solo vettori; `sparse`: solo ricerca testuale;
 * - `hybrid`: le due fuse con RRF; `hybrid-rerank` (default): poi il reranker e il taglio.
 * Le prime tre servono a confrontare le varianti nella valutazione.
 */
export type SearchStrategy = "dense" | "sparse" | "hybrid" | "hybrid-rerank";

export interface SearchOptions {
  /** Chunk restituiti; 10 è quanto riceve l'LLM (deciso in M1). */
  topK?: number;
  /** Limita la ricerca a questi siti. */
  sourceIds?: readonly string[];
  /**
   * Limita la ricerca ai ristoranti con queste sedi, e ai loro chunk di quelle sedi o validi
   * per tutto il ristorante (vedi `findMentionedLocations`).
   */
  locationIds?: readonly string[];
  strategy?: SearchStrategy;
  /**
   * Chunk al massimo per ristorante, per le domande che ne riguardano più di uno (vedi
   * `questionScope`). Senza, i chunk migliori passano da qualunque sito arrivino.
   */
  maxPerSource?: number;
  /**
   * Testo per la ricerca testuale, se diverso dalla domanda: la chat ci aggiunge parole chiave
   * e nomi propri della riscrittura. Il reranker usa sempre `query`.
   */
  sparseQuery?: string;
  /** Testo per il vettore, se diverso dalla domanda: senza la città, quando è già un filtro. */
  denseQuery?: string;
}

export const SEARCH_DEFAULTS = {
  topK: 10,
  /** Candidati presi da ciascuna ricerca prima della fusione. */
  candidatesPerSearch: 40,
  /** Candidati dati al reranker: più sono, più costa e più tempo ci vuole. */
  rerankCandidates: 20,
  /** Chunk per ristorante che vanno all'LLM quando la domanda ne riguarda più di uno. */
  maxPerSource: 3,
  /**
   * Con il limite per ristorante: candidati per ristorante (qualcuno in più di `maxPerSource`,
   * così tra quelli sceglie il reranker) e candidati in tutto. Dal database se ne prendono di
   * più, perché poi si tolgono i doppioni.
   */
  perSourceFetched: 8,
  perSourceCandidates: 4,
  perSourceRerankCandidates: 32,
  /**
   * Dopo il rerank passano all'LLM solo i chunk con almeno questa frazione del punteggio del
   * primo. I punteggi del reranker cambiano molto da domanda a domanda (il chunk giusto può
   * valere 0,2 o 0,8), quindi una soglia fissa taglierebbe risposte giuste: una relativa no.
   */
  relativeCutoff: 0.5,
  /**
   * Se anche il migliore è sotto questo punteggio, il sito non ha la risposta: nessun chunk.
   * Misurato sul set di valutazione (2026-12-18): nelle domande senza risposta il migliore
   * prende 0,008–0,093, in quelle con risposta almeno 0,199. 0,15 sta in mezzo.
   */
  minScore: 0.15,
} as const;

export interface SearchHit extends ChunkDetails {
  /** Posizione (da 1) nella ricerca per vettori e in quella testuale; null se assente. */
  denseRank: number | null;
  sparseRank: number | null;
  rrfScore: number;
  /** Punteggio del reranker (0–1); null se non usato o non riuscito. */
  rerankScore: number | null;
}

export interface SearchResult {
  /** I chunk che vanno all'LLM, dal più pertinente. */
  hits: SearchHit[];
  /** Candidati riordinati dal reranker ma esclusi dal taglio o dal limite per ristorante. */
  discarded: SearchHit[];
  /** false se il reranker era previsto ma è fallito (si usa l'ordine della fusione). */
  reranked: boolean;
  timings: { embedMs: number; dbMs: number; rerankMs: number };
}

export class EmbeddingModelMismatchError extends Error {}

/** Il testo che il reranker legge: lo stesso che ha avuto l'embedding. */
const rerankText = (hit: ChunkDetails) => `${hit.contextHeader}\n\n${hit.content}`;

/**
 * Ricerca dei chunk per una domanda.
 * Il vettore della domanda si calcola fuori dalla transazione; le due ricerche e il caricamento
 * dei chunk stanno in una transazione di sola lettura (serve per le impostazioni `set local`
 * dell'indice HNSW, che con il pooler in transaction mode valgono solo dentro una transazione).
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
        // Con il limite servono tutti i punteggi: i primi 10 potrebbero essere di un solo sito.
        maxPerSource ? candidates.length : topK,
      );
      hits = order.flatMap(({ index, score }) => {
        const hit = candidates[index];
        return hit ? [{ ...hit, rerankScore: score }] : [];
      });
      reranked = true;
    } catch (error) {
      // Meglio risultati un po' meno ordinati che nessuna risposta: si tiene l'ordine RRF.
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

/** Il taglio dopo il rerank (vedi SEARCH_DEFAULTS.relativeCutoff e minScore). */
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

/** Una sede con la sua scheda: indirizzo, cucina e orari ricavati dal sito. */
export type LocationCard = Omit<LocationRow, "aliases">;

const toCard = ({ aliases: _, ...card }: LocationRow): LocationCard => card;

/**
 * Le sedi che un testo nomina, per città ("a Pescara") o per altro nome ("Stella Polare").
 * Confronto per parole intere con le sedi note, senza modello: costa una query.
 */
export async function findMentionedLocations(db: Db, text: string): Promise<LocationCard[]> {
  return mentionedLocations(text, await activeLocations(db)).map(toCard);
}

export interface QuestionScope {
  /** Le sedi nominate dalla domanda. */
  locations: LocationCard[];
  /**
   * Le sedi a cui limitare la ricerca: quelle nominate e, se si cerca un ristorante per tipo di
   * cucina, solo quelle che lo dichiarano. Vuoto: si cerca ovunque.
   */
  searchIn: string[];
  /** Se la domanda cerca un ristorante per tipo di cucina (`asksVenueByCuisine`). */
  byCuisine: boolean;
  /** Città e altri nomi di quelle sedi, da togliere dal testo da cercare (`withoutPlaces`). */
  placeNames: string[];
  /** Limite di chunk per ristorante; assente se la domanda ne riguarda uno solo. */
  maxPerSource?: number;
  /**
   * Le sedi di cui dare la scheda al modello: quelle nominate, quelle dei ristoranti nominati,
   * altrimenti tutte; solo quelle con il tipo di cucina chiesto, se ce n'è uno. Così una domanda
   * su più ristoranti ("di pesce, aperti la domenica") ha orari e cucina di ognuno, anche se i
   * chunk con quei dati non sono tra i primi 10.
   */
  cards: LocationCard[];
}

/**
 * Di quali ristoranti e luoghi parla una domanda. `placesText` è dove cercare i luoghi, dal
 * testo da preferire al ripiego. I ristoranti si cercano solo nella domanda intera, senza nomi
 * propri aggiunti: "Marinara" da solo non dice se è la pizza.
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
  // Un ristorante nominato che in quella città non c'è: la città viene dalla conversazione di
  // prima ("e Taverna 12?" dopo una domanda su Chieti), vale il ristorante.
  if (all.some(isNamed) && locations.length > 0 && !locations.some(isNamed)) locations = [];
  const inPlace = locations.length > 0 ? locations : all;
  const ofNamed = inPlace.filter(isNamed);
  const single = new Set(locations.map((l) => l.sourceId)).size === 1;
  // Un ristorante nominato senza sedi note non ha schede: quelle degli altri non servono.
  const cards = named.size > 0 ? ofNamed : withAskedCuisine(question, inPlace);
  // Il testo di un ristorante di altra cucina, se arriva al modello, finisce nella risposta.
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
