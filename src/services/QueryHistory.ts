import { HISTORY_QUERIES_KEY } from "./storage/Keys";
import { storageMap } from "./storage/StorageManager";

const MAX_ENTRIES = 20;

const stored = () => storageMap("history");

/** Recent searches, newest first */
export function getHistory(): string[] {
  const queries = stored().get(HISTORY_QUERIES_KEY);
  return Array.isArray(queries)
    ? queries.filter((q): q is string => typeof q === "string")
    : [];
}

function saveHistory(queries: string[]): string[] {
  try {
    stored().set(HISTORY_QUERIES_KEY, queries);
  } catch {
    // Too large to store; history is a convenience
  }
  return queries;
}

/** Move a query to the front of the history */
export function addToHistory(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return getHistory();
  return saveHistory(
    [trimmed, ...getHistory().filter((q) => q !== trimmed)].slice(
      0,
      MAX_ENTRIES,
    ),
  );
}

export function removeFromHistory(query: string): string[] {
  return saveHistory(getHistory().filter((q) => q !== query));
}
