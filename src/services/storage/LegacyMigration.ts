import type { JsonValue } from "./KvBackend";
import type { KvMap } from "./KvMap";
import type { StorageGroup } from "./Namespaces";
import {
  HISTORY_QUERIES_KEY,
  LEGACY_KEYS,
  membersKey,
  PORTABLE_CONFIG_FIELDS,
  SETTINGS_CONFIG_KEY,
  SETTINGS_RESULT_FILTERS_KEY,
  SETTINGS_TIMELINE_MAP_KEY,
  SETTINGS_TIMELINE_SPAN_KEY,
  SYNC_CONFIG_KEY,
  SYNC_HISTORY_KEY,
  SYNC_LEGACY_LAST_RUN_KEY,
  type StoredCursor,
  type StoredMembers,
} from "./Keys";

/** Set once the localStorage data has been moved into IndexedDB */
export const LEGACY_MIGRATED_FLAG = "kv-migrated-v1";

type LegacyStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function readJson(storage: LegacyStorage, key: string): JsonValue | undefined {
  const raw = storage.getItem(key);
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Store a value, logging instead of failing when it's over the size limit */
function put(map: KvMap, key: string, value: JsonValue, large = false): void {
  try {
    if (large) map.setLarge(key, value);
    else map.set(key, value);
  } catch (error) {
    console.warn(`Couldn't move ${key} into storage`, error);
  }
}

/**
 * Move the data older versions kept in localStorage into the storage maps:
 * once, and only into namespaces that don't hold it already. Device-only
 * config stays in localStorage. Returns whether anything ran.
 */
export function migrateLegacyStorage(
  maps: Record<StorageGroup, KvMap>,
  storage: LegacyStorage,
): boolean {
  if (storage.getItem(LEGACY_MIGRATED_FLAG)) return false;
  const { settings, history, sync } = maps;

  const config = readJson(storage, LEGACY_KEYS.config);
  if (isRecord(config)) {
    const [portable] = splitConfig(config);
    if (!settings.has(SETTINGS_CONFIG_KEY))
      put(settings, SETTINGS_CONFIG_KEY, portable);
  }

  const filters = readJson(storage, LEGACY_KEYS.resultFilters);
  if (isRecord(filters) && !settings.has(SETTINGS_RESULT_FILTERS_KEY))
    put(settings, SETTINGS_RESULT_FILTERS_KEY, filters);

  const timelineMap = storage.getItem(LEGACY_KEYS.timelineMap);
  if (
    (timelineMap === "on" || timelineMap === "off") &&
    !settings.has(SETTINGS_TIMELINE_MAP_KEY)
  )
    put(settings, SETTINGS_TIMELINE_MAP_KEY, timelineMap === "on");

  const span = Number(storage.getItem(LEGACY_KEYS.timelineSpan));
  if (
    storage.getItem(LEGACY_KEYS.timelineSpan) !== null &&
    Number.isFinite(span) &&
    !settings.has(SETTINGS_TIMELINE_SPAN_KEY)
  )
    put(settings, SETTINGS_TIMELINE_SPAN_KEY, span);

  const queries = readJson(storage, LEGACY_KEYS.queries);
  if (Array.isArray(queries) && !history.has(HISTORY_QUERIES_KEY))
    put(history, HISTORY_QUERIES_KEY, queries);

  const syncConfig = readJson(storage, LEGACY_KEYS.syncConfig);
  if (isRecord(syncConfig) && !sync.has(SYNC_CONFIG_KEY))
    put(sync, SYNC_CONFIG_KEY, syncConfig, true);

  const runs = readJson(storage, LEGACY_KEYS.syncHistory);
  if (Array.isArray(runs) && !sync.has(SYNC_HISTORY_KEY))
    put(sync, SYNC_HISTORY_KEY, runs, true);

  const lastRun = readJson(storage, LEGACY_KEYS.syncLastRun);
  if (isRecord(lastRun) && !sync.has(SYNC_LEGACY_LAST_RUN_KEY))
    put(sync, SYNC_LEGACY_LAST_RUN_KEY, lastRun, true);

  const members = readJson(storage, LEGACY_KEYS.syncMembers);
  if (isRecord(members))
    for (const [source, pubkeys] of Object.entries(members)) {
      const key = membersKey(source);
      if (sync.has(key)) continue;
      const value: StoredMembers = {
        source,
        pubkeys: Array.isArray(pubkeys)
          ? pubkeys.filter((p): p is string => typeof p === "string")
          : null,
      };
      put(sync, key, value as unknown as JsonValue, true);
    }

  const state = readJson(storage, LEGACY_KEYS.syncState);
  if (isRecord(state) && maps["sync-cursors"].size === 0) {
    const cursors = isRecord(state.cursors) ? state.cursors : {};
    const lastSynced = isRecord(state.lastSynced) ? state.lastSynced : {};
    for (const pubkey of new Set([
      ...Object.keys(cursors),
      ...Object.keys(lastSynced),
    ])) {
      const cursor = cursors[pubkey];
      const synced = lastSynced[pubkey];
      const value: StoredCursor = {
        ...(pubkey in cursors && {
          cursor: typeof cursor === "number" ? cursor : null,
        }),
        ...(typeof synced === "number" && { lastSynced: synced }),
      };
      put(maps["sync-cursors"], pubkey, value as unknown as JsonValue);
    }
  }

  const results = readJson(storage, LEGACY_KEYS.syncResults);
  if (isRecord(results) && maps["sync-results"].size === 0)
    for (const [pubkey, record] of Object.entries(results))
      put(maps["sync-results"], pubkey, record);

  return true;
}

/** A config's portable fields, and the ones that stay on this device */
function splitConfig(
  config: Record<string, JsonValue>,
): [Record<string, JsonValue>, Record<string, JsonValue>] {
  const portable: Record<string, JsonValue> = {};
  const device: Record<string, JsonValue> = {};
  for (const [field, value] of Object.entries(config)) {
    if ((PORTABLE_CONFIG_FIELDS as readonly string[]).includes(field))
      portable[field] = value;
    else device[field] = value;
  }
  return [portable, device];
}

/**
 * Once the moved data is written: remove the moved localStorage keys, keep
 * only the device fields of the config, and mark the migration done
 */
export function finishLegacyMigration(storage: LegacyStorage): void {
  const config = readJson(storage, LEGACY_KEYS.config);
  if (isRecord(config))
    storage.setItem(LEGACY_KEYS.config, JSON.stringify(splitConfig(config)[1]));
  for (const [name, key] of Object.entries(LEGACY_KEYS))
    if (name !== "config") storage.removeItem(key);
  storage.setItem(LEGACY_MIGRATED_FLAG, "1");
}
