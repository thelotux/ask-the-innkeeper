import { extractText, getDocumentProxy } from "unpdf";
import { tidy } from "./html-to-markdown";

/**
 * A PDF's text layer, page after page, without the layout. It is no longer the conversion used for
 * indexing (the model does that, see pdf-transcription.ts): it is used to check the transcription.
 * A PDF made only of images gives empty text.
 */
export async function pdfTextLayer(body: Uint8Array): Promise<string> {
  // PDF.js takes ownership of the buffer: pass it a copy so the caller can reuse its own.
  const pdf = await getDocumentProxy(new Uint8Array(body));
  try {
    const { text } = await extractText(pdf, { mergePages: true });
    return tidy(text);
  } finally {
    await pdf.loadingTask.destroy();
  }
}
