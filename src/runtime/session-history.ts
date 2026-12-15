import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { readQueuedUserTurn } from "./queued-user-turn.js";
import { historyContent, sessionHistory } from "../kit/session/session-history.js";

export {
  HISTORY_PAGE_CHARS,
  HistoryReadError,
  historyPage,
  type HistoryMatch,
  type HistoryRead,
  type HistoryRole,
  type HistorySearch
} from "../kit/session/session-history.js";

/** Formicand's own words of the user: an answer, a message delivered mid-run, or a queued turn. */
export function historyUserText(entry: SessionEntry): string | undefined {
  if (entry.type === "custom_message") {
    const details = entry.details as { message?: unknown; answer?: unknown } | undefined;
    if (entry.customType === "formicand-human-answer" && typeof details?.answer === "string")
      return details.answer;
    if (
      (entry.customType === "formicand-user-message" || entry.customType === "formicand-user-turn") &&
      typeof details?.message === "string"
    )
      return details.message;
  }
  if (entry.type !== "message" || entry.message.role !== "user") return;
  const { content } = entry.message;
  return readQueuedUserTurn(content)?.text ?? historyContent(content).text;
}

/** Formicand's sessions, the user's words found where Formicand puts them. */
export const formicandHistory = sessionHistory(historyUserText);
export const historyRole = formicandHistory.role;
export const historyContentForEntry = formicandHistory.content;
export const searchHistoryEntries = formicandHistory.search;
export const historyEntryById = formicandHistory.entryById;
export const readHistoryEntry = formicandHistory.read;
