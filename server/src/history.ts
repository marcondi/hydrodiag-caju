// History search / health filter / pagination (rodada 3, item 7).
//
// Pure logic, shared by the listSessions action and the regression
// suite: the action loads the sessions with their documents, turns
// and health classification, and this module decides which sessions
// match the operator's search + state filter and which page of the
// result is returned. Searching is accent- and case-insensitive and
// every typed term must appear somewhere in the session (title =
// alarm, turn question/markdown = alarm + panel names, document
// names = caderno names), so "pressao uhlm" finds "baixa pressão de
// óleo na UHLM" and "unifilar geradores" finds the session by its
// drawing.

export type HistoryHealthFilter =
  | "all"
  | "complete"
  | "reading"
  | "failed"
  | "partial"
  | "pending"
  | "duplicate"
  | "empty";

export const HISTORY_HEALTH_FILTERS: HistoryHealthFilter[] = [
  "all",
  "complete",
  "reading",
  "failed",
  "partial",
  "pending",
  "duplicate",
  "empty",
];

export function normalizeHistorySearchText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export interface HistorySearchableSession {
  title: string;
  documentNames: string[];
  /** Alarm questions + diagnosis texts (panel names live here). */
  turnTexts: string[];
}

export function sessionMatchesHistorySearch(
  session: HistorySearchableSession,
  query: string,
): boolean {
  const terms = normalizeHistorySearchText(query).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = normalizeHistorySearchText(
    [session.title, ...session.documentNames, ...session.turnTexts].join("\n"),
  );
  return terms.every((term) => haystack.includes(term));
}

export interface HistoryHealthState {
  healthKind: string;
  hasDuplicate: boolean;
}

// "duplicate" is its own filter even though a session with a complete
// caderno + a non-blocking duplicate classifies as "complete": the
// operator must be able to find exactly the sessions that still carry
// a duplicate awaiting his removal decision.
export function sessionMatchesHistoryHealth(
  state: HistoryHealthState,
  filter: HistoryHealthFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "duplicate") return state.hasDuplicate;
  return state.healthKind === filter;
}

export interface HistoryPage<T> {
  page: T[];
  total: number;
  hasMore: boolean;
  nextOffset: number | null;
}

export function paginateHistory<T>(
  items: T[],
  offset: number,
  limit: number,
): HistoryPage<T> {
  const safeOffset = Math.max(0, Math.floor(offset) || 0);
  const safeLimit = Math.max(1, Math.floor(limit) || 1);
  const page = items.slice(safeOffset, safeOffset + safeLimit);
  const consumed = safeOffset + page.length;
  const hasMore = consumed < items.length;
  return {
    page,
    total: items.length,
    hasMore,
    nextOffset: hasMore ? consumed : null,
  };
}
