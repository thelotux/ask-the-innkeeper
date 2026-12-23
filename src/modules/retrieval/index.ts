/**
 * `retrieval` module: finds the chunks that help answer a question.
 * Vector and full-text search, merged with Reciprocal Rank Fusion, then a reranker.
 * It owns no tables: it reads those of ingestion, documents and sources in SQL.
 */
export {
  EmbeddingModelMismatchError,
  findMentionedLocations,
  type LocationCard,
  type QuestionScope,
  questionScope,
  type RetrievalDeps,
  SEARCH_DEFAULTS,
  type SearchHit,
  type SearchOptions,
  type SearchResult,
  type SearchStrategy,
  search,
  selectForLlm,
} from "./application/search";
export { diversify } from "./domain/diversify";
export { withoutDuplicates } from "./domain/duplicates";
export { RRF_K, reciprocalRankFusion } from "./domain/rrf";
