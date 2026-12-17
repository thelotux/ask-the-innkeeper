import { extractText, getDocumentProxy } from "unpdf";
import { tidy } from "./html-to-markdown";

/**
 * Testo di un PDF (spesso il menu). Un PDF non ha titoli marcati: il risultato sono
 * paragrafi, una pagina dopo l'altra. Un PDF fatto solo di immagini dà testo vuoto (niente OCR).
 */
export async function pdfToMarkdown(body: Uint8Array): Promise<string> {
  // PDF.js si prende il buffer: gli si passa una copia, così chi chiama può riusare il suo.
  const pdf = await getDocumentProxy(new Uint8Array(body));
  try {
    const { text } = await extractText(pdf, { mergePages: true });
    return tidy(text);
  } finally {
    await pdf.loadingTask.destroy();
  }
}
