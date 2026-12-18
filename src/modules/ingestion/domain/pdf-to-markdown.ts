import { extractText, getDocumentProxy } from "unpdf";
import { tidy } from "./html-to-markdown";

/**
 * Il livello di testo di un PDF, una pagina dopo l'altra, senza impaginazione. Non è più la
 * conversione usata per indicizzare (la fa il modello, vedi pdf-transcription.ts): serve a
 * controllare la trascrizione. Un PDF fatto solo di immagini dà testo vuoto.
 */
export async function pdfTextLayer(body: Uint8Array): Promise<string> {
  // PDF.js si prende il buffer: gli si passa una copia, così chi chiama può riusare il suo.
  const pdf = await getDocumentProxy(new Uint8Array(body));
  try {
    const { text } = await extractText(pdf, { mergePages: true });
    return tidy(text);
  } finally {
    await pdf.loadingTask.destroy();
  }
}
