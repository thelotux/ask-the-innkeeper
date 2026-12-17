/**
 * Modulo `retrieval`: trova i chunk utili per una domanda.
 * Ricerca per vettori e testuale, fuse con Reciprocal Rank Fusion, poi un reranker.
 * Non possiede tabelle: legge in SQL quelle di ingestion, documents e sources.
 */
export {
  EmbeddingModelMismatchError,
  type RetrievalDeps,
  SEARCH_DEFAULTS,
  type SearchHit,
  type SearchOptions,
  type SearchResult,
  type SearchStrategy,
  search,
  selectForLlm,
} from "./application/search";
export { RRF_K, reciprocalRankFusion } from "./domain/rrf";
