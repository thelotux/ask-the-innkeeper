/**
 * `chat` module: conversations and answers.
 * - conversations/: conversations, messages, citations, history;
 * - orchestration/: question rewriting, search, prompt, streaming, saving.
 */
export {
  type ConversationView,
  createConversation,
  failStaleStreamingMessages,
  getConversation,
  STALE_STREAMING_MS,
} from "./conversations/conversations";
export { answerHasSources, stripCitationMarkers } from "./domain/citations";
export { ANSWER_PROMPT, REWRITE_PROMPT } from "./domain/prompts";
export {
  answerQuestion,
  CHAT_SETTINGS,
  type ChatDeps,
  type ChatEvent,
  type ChatSource,
  ConversationNotFoundError,
} from "./orchestration/answer";
export { buildSearchRequest } from "./orchestration/rewrite";
