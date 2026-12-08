import {
  DEFAULT_LOCAL_RELAYS,
  DEFAULT_LOOKUP_RELAYS,
  DEFAULT_LOOKUP_PROVIDERS,
  type Config,
  type LookupProviderId,
} from "../../services/ConfigService";
import type { SyncAppConfig } from "../../services/SyncTypes";
import {
  syncDraftFromConfig,
  type SyncSettingsDraft,
} from "./SyncSettingsDraft";

/** Lookup providers in the order settings list them when none are configured */
export const LOOKUP_PROVIDERS: Record<
  LookupProviderId,
  { name: string; description: string }
> = {
  openranking: {
    name: "Open Ranking",
    description:
      "Uses an Open Ranking (ORE) web-of-trust provider for user search",
  },
  nip50: {
    name: "Remote Relay",
    description: "Uses NIP-50 search on a remote relay for user search",
  },
  local: {
    name: "Local",
    description: "Uses NIP-50 search on local relays for user search",
  },
  primal: {
    name: "Primal",
    description: "Uses Primal cache server for user search",
  },
  relatr: {
    name: "Relatr",
    description:
      "Uses the Relatr trust-scored search server (ContextVM over Nostr)",
  },
};

/**
 * The editable form state of the settings page. Empty
 * server URLs and lists mean the app's default is used.
 */
export interface SettingsDraft {
  localRelays: string[];
  /** Empty while the default lookup relays are used */
  lookupRelays: string[];
  blossomProxy: string;
  corsProxyTemplate: string;
  autoPinMedia: boolean;
  autoTrustMedia: boolean;
  /** Every provider in lookup order, enabled ones first as configured */
  providers: { id: LookupProviderId; enabled: boolean }[];
  primalCache: string;
  nip50Relay: string;
  relatrPubkey: string;
  relatrRelays: string[];
  openRankingProvider: string;
  /** Sync options, stored apart from the rest of the config */
  sync: SyncSettingsDraft;
}

export function draftFromConfig(
  config: Config,
  syncConfig: SyncAppConfig,
): SettingsDraft {
  const enabled = config.lookupProviders || DEFAULT_LOOKUP_PROVIDERS;
  const disabled = (Object.keys(LOOKUP_PROVIDERS) as LookupProviderId[]).filter(
    (id) => !enabled.includes(id),
  );

  return {
    // The app's default relays are filled into the config when none are set
    localRelays: sameList(config.localRelays, DEFAULT_LOCAL_RELAYS)
      ? []
      : [...(config.localRelays ?? [])],
    lookupRelays: sameList(config.lookupRelays, DEFAULT_LOOKUP_RELAYS)
      ? []
      : [...(config.lookupRelays ?? [])],
    blossomProxy: config.blossomProxy || "",
    corsProxyTemplate: config.corsProxyTemplate || "",
    autoPinMedia: config.autoPinMedia !== false,
    autoTrustMedia: config.autoTrustMedia !== false,
    providers: [
      ...enabled.map((id) => ({ id, enabled: true })),
      ...disabled.map((id) => ({ id, enabled: false })),
    ],
    primalCache: config.primal?.cache || "",
    nip50Relay: config.nip50?.relay || "",
    relatrPubkey: config.relatr?.pubkey || "",
    relatrRelays: [...(config.relatr?.relays ?? [])],
    openRankingProvider: config.openRanking?.provider || "",
    sync: syncDraftFromConfig(syncConfig),
  };
}

const sameList = (a: readonly string[] = [], b: readonly string[]) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

export function configFromDraft(draft: SettingsDraft): Config {
  const enabledProviders = draft.providers
    .filter((p) => p.enabled)
    .map((p) => p.id);
  const isEnabled = (id: LookupProviderId) => enabledProviders.includes(id);

  const localRelays = [...draft.localRelays];
  const lookupRelays = [...draft.lookupRelays];
  const relatrRelays = [...draft.relatrRelays];
  const relatrPubkey = draft.relatrPubkey.trim();

  return {
    // Unset (not omitted, which would keep the old list when merged) so an
    // empty list falls back to the app's default local relay
    localRelays: localRelays.length > 0 ? localRelays : undefined,
    lookupRelays: lookupRelays.length > 0 ? lookupRelays : undefined,
    primal: isEnabled("primal")
      ? { cache: draft.primalCache.trim() || undefined }
      : undefined,
    nip50: isEnabled("nip50")
      ? { relay: draft.nip50Relay.trim() || undefined }
      : undefined,
    relatr:
      isEnabled("relatr") && (relatrPubkey || relatrRelays.length > 0)
        ? { pubkey: relatrPubkey || undefined, relays: relatrRelays }
        : undefined,
    openRanking: isEnabled("openranking")
      ? { provider: draft.openRankingProvider.trim() || undefined }
      : undefined,
    lookupProviders: enabledProviders,
    blossomProxy: draft.blossomProxy.trim() || undefined,
    corsProxyTemplate: draft.corsProxyTemplate.trim() || undefined,
    autoPinMedia: draft.autoPinMedia,
    autoTrustMedia: draft.autoTrustMedia,
  };
}
