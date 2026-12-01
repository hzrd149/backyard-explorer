import { DEFAULT_LOCAL_RELAYS } from "../../services/ConfigService";
import { normalizeRelay, parseSyncConfig } from "../../services/SyncConfig";
import type { SyncAppConfig } from "../../services/SyncTypes";

/**
 * The relay synced events go to when none is chosen: the first local relay,
 * or the app's default local relay while none is set
 */
export function defaultSyncDestination(localRelays: string[]): string {
  return localRelays[0] ?? DEFAULT_LOCAL_RELAYS[0];
}

/** The sync options as edited in settings, with numbers and lists as text */
export interface SyncSettingsDraft {
  /** "" while the default, the first local relay, is used */
  destination: string;
  lookupRelays: string[];
  extraRelays: string[];
  includeKinds: string;
  excludeKinds: string;
  /** Minutes between automatic syncs, "" for off */
  autoSyncMinutes: string;
  relayAuth: boolean;
  batchSize: string;
  authorConcurrency: string;
  relayConcurrency: string;
  publishConcurrency: string;
  timeoutSeconds: string;
  pageSize: string;
  maxConnections: string;
  maxRelaysPerUser: string;
}

/** Whether two relay URLs are the same relay */
function sameRelay(a: string, b: string): boolean {
  try {
    return normalizeRelay(a, "relay") === normalizeRelay(b, "relay");
  } catch {
    return false;
  }
}

export function syncDraftFromConfig(
  config: SyncAppConfig,
  defaultDestination: string,
): SyncSettingsDraft {
  return {
    destination: sameRelay(config.destination, defaultDestination)
      ? ""
      : config.destination,
    lookupRelays: [...config.lookupRelays],
    extraRelays: [...config.extraRelays],
    includeKinds: config.kinds.include?.join(", ") ?? "",
    excludeKinds: config.kinds.exclude.join(", "),
    autoSyncMinutes: String(config.autoSyncMinutes ?? ""),
    relayAuth: config.relayAuth,
    batchSize: String(config.sync.batchSize),
    authorConcurrency: String(config.sync.authorConcurrency),
    relayConcurrency: String(config.sync.relayConcurrency),
    publishConcurrency: String(config.sync.publishConcurrency),
    timeoutSeconds: String(config.sync.timeoutMs / 1000),
    pageSize: String(config.sync.pageSize),
    maxConnections: String(config.sync.maxConnections ?? ""),
    maxRelaysPerUser: String(config.sync.maxRelaysPerUser ?? ""),
  };
}

function kinds(text: string, name: string): number[] {
  return text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((value) => {
      if (!/^\d+$/.test(value))
        throw new Error(`${name}: ${value} isn't an event kind`);
      return Number(value);
    });
}

function number(text: string, name: string): number {
  const value = Number(text.trim());
  if (!text.trim() || !Number.isFinite(value))
    throw new Error(`${name} must be a number`);
  return value;
}

const optional = (text: string, name: string) =>
  text.trim() ? number(text, name) : null;

/**
 * Applies the edited options to the current sync config, keeping its
 * sources. Throws a readable message when an option is invalid.
 */
export function syncConfigFromDraft(
  draft: SyncSettingsDraft,
  current: SyncAppConfig,
  defaultDestination: string,
): SyncAppConfig {
  const include = kinds(draft.includeKinds, "Kinds to sync");
  return parseSyncConfig({
    ...current,
    destination: draft.destination || defaultDestination,
    lookupRelays: draft.lookupRelays,
    extraRelays: draft.extraRelays,
    kinds: {
      include: include.length ? include : null,
      exclude: kinds(draft.excludeKinds, "Kinds to skip"),
    },
    autoSyncMinutes: optional(draft.autoSyncMinutes, "Automatic sync"),
    relayAuth: draft.relayAuth,
    sync: {
      batchSize: number(draft.batchSize, "Authors per batch"),
      authorConcurrency: number(draft.authorConcurrency, "Batches at once"),
      relayConcurrency: number(draft.relayConcurrency, "Relays at once"),
      publishConcurrency: number(draft.publishConcurrency, "Publishes at once"),
      timeoutMs: Math.round(number(draft.timeoutSeconds, "Timeout") * 1000),
      pageSize: number(draft.pageSize, "Page size"),
      maxConnections: optional(draft.maxConnections, "Most relays per batch"),
      maxRelaysPerUser: optional(
        draft.maxRelaysPerUser,
        "Most relays per author",
      ),
    },
  });
}
