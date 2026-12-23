import { BehaviorSubject } from "rxjs";
import { normalizeRelayUrl, relaySet } from "applesauce-core/helpers";
import { normalizeSyncPubkey } from "./SyncPubkeys";
import {
  describeSource,
  encodeListPointer,
  parseListPointer,
  sourceKey,
} from "./SyncPointers";
import type { JsonValue } from "./storage/KvBackend";
import { SYNC_CONFIG_KEY, type StoredCursor } from "./storage/Keys";
import { storageMap } from "./storage/StorageManager";
import type {
  ListSource,
  PubkeySource,
  SourceConfig,
  SyncAppConfig,
  SyncState,
} from "./SyncTypes";

export const MAX_SYNC_MONITORS = 2;

export function defaultSyncConfig(): SyncAppConfig {
  return {
    version: 1,
    extraRelays: [],
    monitorPubkeys: [],
    kinds: { include: null, exclude: [] },
    sync: {
      relayConcurrency: 10,
      publishConcurrency: 8,
      timeoutMs: 30_000,
      pageSize: 500,
      maxRelaysPerUser: null,
    },
    sources: [],
    autoSyncMinutes: null,
    relayAuth: false,
  };
}

export function emptySyncState(): SyncState {
  return { version: 1, cursors: {}, lastSynced: {} };
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, name: string, minimum = 1): number {
  if (!Number.isInteger(value) || (value as number) < minimum) {
    throw new Error(
      `${name} must be an integer greater than or equal to ${minimum}`,
    );
  }
  return value as number;
}

/** An optional positive integer: undefined or null means unset */
function optionalInteger(value: unknown, name: string): number | null {
  return value === undefined || value === null ? null : integer(value, name);
}

function integerList(value: unknown, name: string): number[] {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  const result = value.map((entry, index) =>
    integer(entry, `${name}[${index}]`, 0),
  );
  return [...new Set(result)].sort((a, b) => a - b);
}

/**
 * Normalizes a relay URL, inferring wss:// for bare hosts and mapping http(s)
 * to ws(s). Throws for any other scheme.
 */
export function normalizeRelay(value: unknown, name: string): string {
  if (typeof value !== "string")
    throw new Error(`${name} must be a relay URL string`);
  const raw = value.trim();
  if (!raw) throw new Error(`${name} must be a relay URL string`);

  const scheme = raw.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase();
  if (scheme && !["ws", "wss", "http", "https"].includes(scheme)) {
    throw new Error(`${name} must use ws:// or wss://`);
  }
  // normalizeRelayUrl only infers a protocol when the value has no scheme at
  // all, so "localhost:4869" would parse as a custom scheme. Prefix those first
  const url = scheme ? raw : `wss://${raw}`;

  let normalized: string;
  try {
    normalized = normalizeRelayUrl(url);
  } catch {
    throw new Error(`${name} is not a valid URL: ${value}`);
  }
  const protocol = new URL(normalized).protocol;
  if (protocol !== "ws:" && protocol !== "wss:") {
    throw new Error(`${name} must use ws:// or wss://`);
  }
  return normalized.replace(/\/$/, "");
}

function relayList(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  const normalized = value.map((entry, index) =>
    normalizeRelay(entry, `${name}[${index}]`),
  );
  return relaySet(normalized);
}

function label(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${name} must be a non-empty string`);
  return value.trim();
}

function pubkeySource(
  source: Record<string, unknown>,
  name: string,
): PubkeySource {
  if (typeof source.pubkey !== "string")
    throw new Error(`${name}.pubkey must be a string`);
  const pubkey = normalizeSyncPubkey(source.pubkey);
  if (!pubkey) throw new Error(`${name}.pubkey is invalid`);
  const text = label(source.label, `${name}.label`);
  return { type: "pubkey", pubkey, ...(text !== undefined && { label: text }) };
}

function listSource(source: Record<string, unknown>, name: string): ListSource {
  if (typeof source.pointer !== "string")
    throw new Error(`${name}.pointer must be a string`);
  const pointer = parseListPointer(source.pointer);
  if (!pointer)
    throw new Error(`${name}.pointer must be a naddr, nevent, or note string`);
  const text = label(source.label, `${name}.label`);
  return {
    type: "list",
    pointer: encodeListPointer(pointer),
    ...(text !== undefined && { label: text }),
  };
}

function sourceList(value: unknown): SourceConfig[] {
  if (!Array.isArray(value)) throw new Error("sources must be an array");
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const name = `sources[${index}]`;
    const source = object(entry, name);
    // "pubkey" is the default so configs predating the tagged union stay valid
    const type = source.type ?? "pubkey";
    if (type !== "pubkey" && type !== "list") {
      throw new Error(`${name}.type must be "pubkey" or "list"`);
    }

    const parsed =
      type === "list" ? listSource(source, name) : pubkeySource(source, name);
    const key = sourceKey(parsed);
    if (seen.has(key))
      throw new Error(
        `sources contains duplicate ${type} ${describeSource(parsed)}`,
      );
    seen.add(key);
    return parsed;
  });
}

/** Validates and normalizes a stored sync config */
export function parseSyncConfig(value: unknown): SyncAppConfig {
  const root = object(value, "config");
  if (root.version !== 1) throw new Error("config.version must be 1");
  const kinds = object(root.kinds, "kinds");
  const include =
    kinds.include === null ? null : integerList(kinds.include, "kinds.include");
  const exclude = integerList(kinds.exclude, "kinds.exclude");
  if (include && include.some((kind) => exclude.includes(kind))) {
    throw new Error("kinds.include and kinds.exclude must not overlap");
  }
  const sync = object(root.sync, "sync");
  const monitors = root.monitorPubkeys ?? [];
  if (!Array.isArray(monitors))
    throw new Error("monitorPubkeys must be an array");
  const monitorPubkeys = [
    ...new Set(
      monitors.map((value) => {
        const key = typeof value === "string" && normalizeSyncPubkey(value);
        if (!key) throw new Error("Invalid relay monitor public key");
        return key;
      }),
    ),
  ];
  if (monitorPubkeys.length > MAX_SYNC_MONITORS)
    throw new Error(`Select at most ${MAX_SYNC_MONITORS} relay monitors`);
  if (root.relayAuth !== undefined && typeof root.relayAuth !== "boolean") {
    throw new Error("relayAuth must be a boolean");
  }

  return {
    version: 1,
    extraRelays: relayList(root.extraRelays, "extraRelays"),
    monitorPubkeys,
    kinds: { include, exclude },
    sync: {
      relayConcurrency: integer(sync.relayConcurrency, "sync.relayConcurrency"),
      publishConcurrency: integer(
        sync.publishConcurrency,
        "sync.publishConcurrency",
      ),
      timeoutMs: integer(sync.timeoutMs, "sync.timeoutMs"),
      pageSize: integer(sync.pageSize, "sync.pageSize"),
      maxRelaysPerUser: optionalInteger(
        sync.maxRelaysPerUser,
        "sync.maxRelaysPerUser",
      ),
    },
    sources: sourceList(root.sources),
    autoSyncMinutes: optionalInteger(root.autoSyncMinutes, "autoSyncMinutes"),
    relayAuth: root.relayAuth ?? false,
  };
}

/** Validates stored sync state */
export function parseSyncState(value: unknown): SyncState {
  const root = object(value, "state");
  if (root.version !== 1) throw new Error("state.version must be 1");
  const raw = object(root.cursors, "state.cursors");

  const cursors: Record<string, number | null> = {};
  for (const [key, cursor] of Object.entries(raw)) {
    if (!/^[0-9a-f]{64}$/.test(key)) {
      throw new Error(`state cursor key is not canonical hex: ${key}`);
    }
    if (
      cursor !== null &&
      (!Number.isInteger(cursor) || (cursor as number) < 0)
    ) {
      throw new Error(
        `state cursor for ${key} must be null or a non-negative integer`,
      );
    }
    cursors[key] = cursor as number | null;
  }

  // Older state has no lastSynced; those authors simply sync first
  const lastSynced: Record<string, number> = {};
  if (root.lastSynced !== undefined) {
    for (const [key, time] of Object.entries(
      object(root.lastSynced, "state.lastSynced"),
    )) {
      if (!/^[0-9a-f]{64}$/.test(key))
        throw new Error(`state lastSynced key is not canonical hex: ${key}`);
      lastSynced[key] = integer(time, `state.lastSynced[${key}]`, 0);
    }
  }
  return { version: 1, cursors, lastSynced };
}

/** The stored sync config, or the defaults */
export function loadSyncConfig(): SyncAppConfig {
  const stored = storageMap("sync").getLarge(SYNC_CONFIG_KEY);
  if (stored !== undefined) {
    try {
      return parseSyncConfig(stored);
    } catch (error) {
      console.error("Failed to load the sync config:", error);
    }
  }
  return defaultSyncConfig();
}

const syncConfigSubject = new BehaviorSubject(loadSyncConfig());
export const syncConfig$ = syncConfigSubject.asObservable();

// Sources or options changed on another device, found after the app started
storageMap("sync").onRefresh((keys) => {
  if (keys.includes(SYNC_CONFIG_KEY)) syncConfigSubject.next(loadSyncConfig());
});

/** The relays synced events are copied to: the app's local relays, normalized */
export function syncDestinations(localRelays: readonly string[]): string[] {
  const relays = localRelays.flatMap((relay, index) => {
    try {
      return [normalizeRelay(relay, `localRelays[${index}]`)];
    } catch {
      return [];
    }
  });
  return [...new Set(relays)];
}

/** Validates and stores the sync config; throws when it is invalid */
export function saveSyncConfig(config: SyncAppConfig): SyncAppConfig {
  const parsed = parseSyncConfig(config);
  storageMap("sync").setLarge(SYNC_CONFIG_KEY, parsed as unknown as JsonValue);
  syncConfigSubject.next(parsed);
  return parsed;
}

/** The stored cursors, one storage key per author */
export function loadSyncState(): SyncState {
  const state: SyncState = { version: 1, cursors: {}, lastSynced: {} };
  for (const [pubkey, value] of storageMap("sync-cursors").entries()) {
    const stored = value as StoredCursor | null;
    if (stored?.cursor !== undefined) state.cursors[pubkey] = stored.cursor;
    if (stored?.lastSynced !== undefined)
      state.lastSynced[pubkey] = stored.lastSynced;
  }
  try {
    return parseSyncState(state);
  } catch (error) {
    console.error("Failed to load sync cursors:", error);
    return emptySyncState();
  }
}

/** Store the cursors, writing only the authors whose cursor changed */
export function saveSyncState(state: SyncState): void {
  const parsed = parseSyncState(state);
  const map = storageMap("sync-cursors");
  const pubkeys = new Set([
    ...Object.keys(parsed.cursors),
    ...Object.keys(parsed.lastSynced),
  ]);
  for (const pubkey of map.keys()) if (!pubkeys.has(pubkey)) map.delete(pubkey);
  for (const pubkey of pubkeys) {
    const value: StoredCursor = {
      ...(pubkey in parsed.cursors && { cursor: parsed.cursors[pubkey] }),
      ...(pubkey in parsed.lastSynced && {
        lastSynced: parsed.lastSynced[pubkey],
      }),
    };
    if (JSON.stringify(map.get(pubkey)) !== JSON.stringify(value))
      map.set(pubkey, value as JsonValue);
  }
}
