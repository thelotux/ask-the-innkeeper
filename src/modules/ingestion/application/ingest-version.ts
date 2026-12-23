import {
  activateVersion,
  cleanTextKeyOf,
  getVersionToProcess,
  isReady,
  markFailed,
  markReady,
  startProcessing,
} from "@modules/documents";
import { getSourceProfile } from "@modules/sources";
import type { EmbeddingProvider } from "@platform/ai/embeddings";
import type { PdfReader } from "@platform/ai/pdf-reader";
import type { Db } from "@platform/db/client";
import type { FileStorage } from "@platform/storage/file-storage";
import { pdfTextLayer } from "../domain/pdf-to-markdown";
import {
  PDF_TRANSCRIPTION_PROMPT,
  pricesMissingFromText,
  unwrapMarkdown,
} from "../domain/pdf-transcription";
import { resolveActiveIndex } from "./embedding-index";
import { embeddingTextOf, htmlPageToMarkdown, piecesOf, replaceChunks } from "./index-text";

export interface IngestionDeps {
  db: Db;
  storage: FileStorage;
  embedder: EmbeddingProvider;
  /** Transcribes PDFs to Markdown: every PDF goes through the model. */
  pdfReader: PdfReader;
  /** Where to log transcriptions and warnings (the worker's logger). */
  log?: {
    info: (details: object, message: string) => void;
    warn: (details: object, message: string) => void;
  };
}

/** Token cap for transcribing a PDF: a 12-page menu uses about 7,000. */
const PDF_MAX_TOKENS = 32_000;

export type IngestVersionResult =
  | { outcome: "skipped"; reason: string }
  | { outcome: "failed"; reason: string }
  | { outcome: "superseded"; reason: string }
  | { outcome: "resumed" }
  | { outcome: "active"; chunks: number; tokens: number; characters: number };

const SUPERSEDED = {
  outcome: "superseded",
  reason: "è già attiva una versione più recente della pagina",
} as const;

const shorten = (text: string) => (text.length > 2000 ? `${text.slice(0, 2000)}…` : text);

/** The file name in a URL. An invalid escape ("menu-50%.pdf") is left as it is. */
function fileNameOf(url: string): string {
  const name = new URL(url).pathname.split("/").pop() || "documento.pdf";
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * A PDF as Markdown, read by the model. A model error is rethrown: the job retries, and after the
 * last attempt the version becomes `failed` (no fallback to the raw text, which would pair the
 * wrong prices with the dishes). Prices that don't match the PDF's text only raise a warning.
 */
async function transcribePdf(deps: IngestionDeps, url: string, body: Uint8Array): Promise<string> {
  const filename = fileNameOf(url);
  const { text, usage } = await deps.pdfReader.read({
    instructions: PDF_TRANSCRIPTION_PROMPT.instructions,
    pdf: body,
    filename,
    maxTokens: PDF_MAX_TOKENS,
  });
  const markdown = unwrapMarkdown(text);
  const missing = pricesMissingFromText(markdown, await pdfTextLayer(body).catch(() => ""));
  if (missing.length > 0) {
    deps.log?.warn(
      { url, prices: missing },
      "prezzi trascritti che non compaiono nel testo del PDF",
    );
  }
  deps.log?.info(
    {
      url,
      model: deps.pdfReader.model,
      prompt: `${PDF_TRANSCRIPTION_PROMPT.id}@${PDF_TRANSCRIPTION_PROMPT.version}`,
      ...(usage ? { usage } : {}),
    },
    "PDF trascritto",
  );
  return markdown;
}

/**
 * Processes a downloaded version and makes it searchable:
 * 1. extracts the text (HTML or PDF), removes the noise and saves the Markdown next to the
 *    original;
 * 2. splits it into one chunk per section, each with the header restaurant · page · section;
 * 3. computes the embeddings (outside any transaction: this is the slow part);
 * 4. replaces the version's chunks and vectors in one short transaction;
 * 5. the version becomes `ready` and then `active`: from here the RAG sees this one and not the
 *    previous one.
 * Idempotent per versionId: a version already past `processing` is not processed again. One left in
 * `ready` (the job stopped between the last two steps) is only activated.
 * If a newer version of the page is already active, this one ends as `superseded`.
 * A page with no text fails right away (retrying would change nothing). A temporary error (storage,
 * database) is rethrown, and after the last attempt the version becomes `failed`.
 */
export async function ingestVersion(
  deps: IngestionDeps,
  versionId: string,
  options: { isLastAttempt: boolean },
): Promise<IngestVersionResult> {
  if (!(await startProcessing(deps.db, versionId))) {
    if (!(await isReady(deps.db, versionId))) {
      return { outcome: "skipped", reason: "versione già elaborata o inesistente" };
    }
    return (await activateVersion(deps.db, versionId)) === "active"
      ? { outcome: "resumed" }
      : SUPERSEDED;
  }
  try {
    const version = await getVersionToProcess(deps.db, versionId);
    if (!version) return { outcome: "skipped", reason: "versione inesistente" };
    const source = await getSourceProfile(deps.db, version.sourceId);
    if (!source) return { outcome: "skipped", reason: "sito inesistente" };
    const indexId = await resolveActiveIndex(deps.db, deps.embedder);

    const body = await deps.storage.get(version.storageKey);
    const markdown = version.contentType.includes("pdf")
      ? await transcribePdf(deps, version.url, body)
      : htmlPageToMarkdown(body, version.url, source.rootUrl);

    if (!markdown) {
      const reason = "nessun testo dopo la pulizia (pagina vuota, solo immagini o solo JavaScript)";
      await markFailed(deps.db, versionId, reason);
      return { outcome: "failed", reason };
    }

    const textKey = cleanTextKeyOf(version.storageKey);
    await deps.storage.put(
      textKey,
      new TextEncoder().encode(markdown),
      "text/markdown; charset=utf-8",
    );

    const pieces = piecesOf(markdown, {
      restaurantName: source.restaurantName,
      pageTitle: version.title,
    });
    if (pieces.length === 0) {
      const reason = "solo titoli, nessun testo da indicizzare (es. una pagina con un modulo)";
      await markFailed(deps.db, versionId, reason);
      return { outcome: "failed", reason };
    }
    const vectors = await deps.embedder.embedDocuments(pieces.map(embeddingTextOf));
    // An earlier attempt may have saved part of it: replace everything.
    await replaceChunks(deps.db, { version, indexId, pieces, vectors });

    await markReady(deps.db, versionId);
    if ((await activateVersion(deps.db, versionId)) === "superseded") return SUPERSEDED;
    return {
      outcome: "active",
      chunks: pieces.length,
      tokens: pieces.reduce((sum, piece) => sum + piece.tokenCount, 0),
      characters: markdown.length,
    };
  } catch (error) {
    if (options.isLastAttempt) {
      await markFailed(deps.db, versionId, shorten((error as Error).message));
    }
    throw error;
  }
}
