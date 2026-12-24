/**
 * Public API of the ingestion module: from the downloaded file to text ready for search.
 * Cleaning to Markdown, one chunk per section, embeddings, version activation.
 * Other modules and the apps import only from here.
 */

export { EmbeddingIndexMismatchError, resolveActiveIndex } from "./application/embedding-index";
export {
  type ExtractLocationsDeps,
  type ExtractLocationsResult,
  extractLocations,
  sitesWithStaleLocations,
} from "./application/extract-locations";
export {
  type IngestionDeps,
  type IngestVersionResult,
  ingestVersion,
} from "./application/ingest-version";
export { type ReindexVersionResult, reindexVersion } from "./application/reindex-version";
export {
  type ChunkOptions,
  chunkMarkdown,
  contextHeaderOf,
  DEFAULT_CHUNK_OPTIONS,
  estimateTokens,
  type MarkdownChunk,
  shortPageTitle,
} from "./domain/chunk-markdown";
export { type HtmlToMarkdownOptions, htmlToMarkdown } from "./domain/html-to-markdown";
export {
  cleanCuisine,
  hoursPassages,
  LOCATION_EXTRACTION_PROMPT,
  LOCATION_INPUT_LIMITS,
  locationExtractionInput,
  pageHeadings,
  type SitePage,
  withDistinctAliases,
  withRestaurantName,
} from "./domain/location-extraction";
export { pdfTextLayer } from "./domain/pdf-to-markdown";
export {
  PDF_TRANSCRIPTION_PROMPT,
  pricesMissingFromText,
  unwrapMarkdown,
} from "./domain/pdf-transcription";
