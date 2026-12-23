import type { JsonValue } from "./KvBackend";

/** The most recent searches kept */
export const MAX_HISTORY_ENTRIES = 20;

/** Recent searches from here and from the server, the ones from here first */
export function mergeHistory(local: JsonValue, remote: JsonValue): JsonValue {
  if (!Array.isArray(local)) return remote;
  if (!Array.isArray(remote)) return local;
  return [...new Set([...local, ...remote])].slice(0, MAX_HISTORY_ENTRIES);
}
