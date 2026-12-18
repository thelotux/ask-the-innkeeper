/**
 * API pubblica del modulo ingestion: dal file scaricato al testo pronto per la ricerca.
 * Pulizia in Markdown, chunk per sezione, embedding, attivazione della versione.
 * Gli altri moduli e le app importano solo da qui.
 */

export { EmbeddingIndexMismatchError, resolveActiveIndex } from "./application/embedding-index";
export {
  type IngestionDeps,
  type IngestVersionResult,
  ingestVersion,
} from "./application/ingest-version";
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
export { pdfTextLayer } from "./domain/pdf-to-markdown";
export {
  PDF_TRANSCRIPTION_PROMPT,
  pricesMissingFromText,
  unwrapMarkdown,
} from "./domain/pdf-transcription";
