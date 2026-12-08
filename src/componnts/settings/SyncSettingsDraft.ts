import { parseSyncConfig } from "../../services/SyncConfig";
import type { SyncAppConfig } from "../../services/SyncTypes";

/** The sync options as edited in settings, with numbers and lists as text */
export interface SyncSettingsDraft {
  extraRelays: string[];
  monitorPubkeys: string[];
  includeKinds: string;
  excludeKinds: string;
  /** Minutes between automatic syncs, "" for off */
  autoSyncMinutes: string;
  relayAuth: boolean;
  relayConcurrency: string;
  publishConcurrency: string;
  timeoutSeconds: string;
  pageSize: string;
  maxRelaysPerUser: string;
}

export function syncDraftFromConfig(config: SyncAppConfig): SyncSettingsDraft {
  return {
    extraRelays: [...config.extraRelays],
    monitorPubkeys: [...config.monitorPubkeys],
    includeKinds: config.kinds.include?.join(", ") ?? "",
    excludeKinds: config.kinds.exclude.join(", "),
    autoSyncMinutes: String(config.autoSyncMinutes ?? ""),
    relayAuth: config.relayAuth,
    relayConcurrency: String(config.sync.relayConcurrency),
    publishConcurrency: String(config.sync.publishConcurrency),
    timeoutSeconds: String(config.sync.timeoutMs / 1000),
    pageSize: String(config.sync.pageSize),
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
): SyncAppConfig {
  const include = kinds(draft.includeKinds, "Kinds to sync");
  return parseSyncConfig({
    ...current,
    extraRelays: draft.extraRelays,
    monitorPubkeys: draft.monitorPubkeys,
    kinds: {
      include: include.length ? include : null,
      exclude: kinds(draft.excludeKinds, "Kinds to skip"),
    },
    autoSyncMinutes: optional(draft.autoSyncMinutes, "Automatic sync"),
    relayAuth: draft.relayAuth,
    sync: {
      relayConcurrency: number(draft.relayConcurrency, "Relays at once"),
      publishConcurrency: number(draft.publishConcurrency, "Publishes at once"),
      timeoutMs: Math.round(number(draft.timeoutSeconds, "Timeout") * 1000),
      pageSize: number(draft.pageSize, "Page size"),
      maxRelaysPerUser: optional(
        draft.maxRelaysPerUser,
        "Most relays per author",
      ),
    },
  });
}
