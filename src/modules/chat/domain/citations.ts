import { NOT_FOUND_PHRASE } from "./prompts";

/**
 * Toglie i marker `[1]`, `[1, 3]`, `[1][3]` dal testo. Le risposte salvate con il prompt v1–v2
 * li contengono: nello storico confonderebbero il modello, perché a ogni domanda gli estratti
 * cambiano.
 */
export function stripCitationMarkers(text: string): string {
  return text.replace(/\s?\[\d+(?:\s*,\s*\d+)*\]/g, "");
}

/**
 * Le pagine da mostrare sotto la risposta: le sceglie il sistema, non il modello. Sono quelle
 * degli estratti dati al modello, tranne quando non c'è testo o il modello dice di non aver
 * trovato l'informazione (gli estratti allora parlano d'altro).
 */
export function answerHasSources(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && !trimmed.startsWith(NOT_FOUND_PHRASE);
}
