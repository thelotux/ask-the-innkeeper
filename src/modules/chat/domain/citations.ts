import { NOT_FOUND_PHRASE } from "./prompts";

/**
 * Removes the markers `[1]`, `[1, 3]`, `[1][3]` from the text. Answers saved with prompts v1–v2
 * contain them. In the history they would confuse the model, because the excerpts change with every
 * question.
 */
export function stripCitationMarkers(text: string): string {
  return text.replace(/\s?\[\d+(?:\s*,\s*\d+)*\]/g, "");
}

/**
 * The pages to list under the answer: the system picks them, not the model. They are the pages of
 * the excerpts given to the model, except when there is no text or the model says it did not find
 * the information (the excerpts are then about something else).
 */
export function answerHasSources(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && !trimmed.startsWith(NOT_FOUND_PHRASE);
}
