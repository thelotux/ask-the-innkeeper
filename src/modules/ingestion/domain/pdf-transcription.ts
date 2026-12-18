/**
 * Trascrizione dei PDF (quasi sempre menu) con un modello multimodale. Il testo estratto
 * direttamente dal PDF perde l'impaginazione: i prezzi in colonna si staccano dai piatti,
 * i titoli in font decorativi escono illeggibili, le colonne si mescolano. Il modello vede le
 * pagine come una persona e le riscrive in Markdown con sezioni e una riga per piatto.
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

/** Toglie l'eventuale blocco ```markdown … ``` in cui il modello a volte avvolge la risposta. */
export function unwrapMarkdown(text: string): string {
  const fenced = text.trim().match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/);
  return (fenced?.[1] ?? text).trim();
}

/** I prezzi di un testo, normalizzati: "12,00 €", "12.00", "7.50" → "12.00", "7.50". */
function pricesIn(text: string): string[] {
  // Il Markdown può aver escapato il punto ("7\\.50" a inizio riga): le barre si tolgono.
  return [...text.replaceAll("\\", "").matchAll(/(?<![\d.,])(\d{1,4})[.,](\d{2})(?![\d])/g)].map(
    (m) => `${Number(m[1])}.${m[2]}`,
  );
}

/**
 * Prezzi della trascrizione che non compaiono nel testo del PDF: possibili errori di lettura
 * del modello. È un indizio, non una prova: il testo del PDF a volte spezza i prezzi
 * ("9l'etto .50 €" per 9,50 €). Se il PDF non ha testo (solo immagini) non c'è niente da
 * confrontare e il risultato è vuoto.
 */
export function pricesMissingFromText(transcription: string, pdfText: string): string[] {
  const available = new Set(pricesIn(pdfText));
  if (available.size === 0) return [];
  return [...new Set(pricesIn(transcription))].filter((price) => !available.has(price));
}
