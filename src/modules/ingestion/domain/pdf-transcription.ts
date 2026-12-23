/**
 * Transcribes PDFs (almost always menus) with a multimodal model. Text extracted directly from a
 * PDF loses the layout: prices in a column come apart from the dishes, headings in decorative fonts
 * come out unreadable, columns get mixed. The model sees the pages as a person does and rewrites
 * them in Markdown, with sections and one line per dish.
 */
export const PDF_TRANSCRIPTION_PROMPT = {
  id: "pdf-transcription",
  version: 1,
  instructions: `Trascrivi in Markdown, fedelmente, questo documento pubblicato sul sito di un ristorante.

- Inizia con un titolo "# " con il titolo del documento come scritto. Se non ce n'è uno, usa "# Menu" per un menu, altrimenti un titolo breve che dica cos'è.
- Ogni sezione diventa un titolo "## " con il nome com'è scritto. Se il nome non dice di che portata si tratta, aggiungi tra parentesi la categoria standard: antipasti, primi, secondi, contorni, pizze, dolci, bevande, vini, birre, menu degustazione. Esempio: "## Il buon inizio (antipasti)".
- Ogni piatto o voce è una riga: "- **Nome** — prezzo — descrizione — allergeni: 1, 3". Ometti le parti che non ci sono.
- Nomi, prezzi e ingredienti esattamente come sono scritti: non correggere, non tradurre, non riassumere e non aggiungere niente che non sia nel documento.
- Tieni le note utili: legenda degli allergeni (come elenco), prodotti surgelati, coperto, orari, giorni, condizioni.
- Ignora le parti solo decorative: copertine, loghi, inviti a seguire i social, didascalie delle foto.
- Se il documento non è un menu (orari, eventi, regolamento), trascrivilo con la stessa struttura a titoli.
- Rispondi solo con il Markdown, senza commenti e senza blocchi di codice.`,
} as const;

/** Removes the ```markdown … ``` block the model sometimes wraps the response in. */
export function unwrapMarkdown(text: string): string {
  const fenced = text.trim().match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/);
  return (fenced?.[1] ?? text).trim();
}

/** The prices in a text, normalised: "12,00 €", "12.00", "7.50" → "12.00", "7.50". */
function pricesIn(text: string): string[] {
  // The Markdown may have escaped the dot ("7\\.50" at the start of a line): remove the
  // backslashes.
  return [...text.replaceAll("\\", "").matchAll(/(?<![\d.,])(\d{1,4})[.,](\d{2})(?![\d])/g)].map(
    (m) => `${Number(m[1])}.${m[2]}`,
  );
}

/**
 * Prices in the transcription that don't appear in the PDF's text: possible misreadings by the
 * model. It is a hint, not proof: a PDF's text sometimes splits prices ("9l'etto .50 €" for 9,50
 * €). If the PDF has no text (images only) there is nothing to compare and the result is empty.
 */
export function pricesMissingFromText(transcription: string, pdfText: string): string[] {
  const available = new Set(pricesIn(pdfText));
  if (available.size === 0) return [];
  return [...new Set(pricesIn(transcription))].filter((price) => !available.has(price));
}
