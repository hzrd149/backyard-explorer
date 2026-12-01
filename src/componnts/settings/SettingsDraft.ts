import {
  DEFAULT_LOOKUP_PROVIDERS,
  DEFAULT_NIP50_RELAY,
  DEFAULT_OPEN_RANKING_PROVIDER_URL,
  type Config,
  type LookupProviderId,
} from "../../services/ConfigService";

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

/** The editable form state of the settings page, saved all at once */
export interface SettingsDraft {
  localRelays: string;
  blossomProxy: string;
  autoPinMedia: boolean;
  autoTrustMedia: boolean;
  /** Every provider in lookup order, enabled ones first as configured */
  providers: { id: LookupProviderId; enabled: boolean }[];
  primalCache: string;
  nip50Relay: string;
  relatrPubkey: string;
  relatrRelays: string;
  openRankingProvider: string;
}

export function draftFromConfig(config: Config): SettingsDraft {
  const enabled = config.lookupProviders || DEFAULT_LOOKUP_PROVIDERS;
  const disabled = (Object.keys(LOOKUP_PROVIDERS) as LookupProviderId[]).filter(
    (id) => !enabled.includes(id),
  );

  return {
    localRelays: config.localRelays?.join("\n") || "",
    blossomProxy: config.blossomProxy || "",
    autoPinMedia: config.autoPinMedia !== false,
    autoTrustMedia: config.autoTrustMedia !== false,
    providers: [
      ...enabled.map((id) => ({ id, enabled: true })),
      ...disabled.map((id) => ({ id, enabled: false })),
    ],
    primalCache: config.primal?.cache || "",
    nip50Relay: config.nip50?.relay || DEFAULT_NIP50_RELAY,
    relatrPubkey: config.relatr?.pubkey || "",
    relatrRelays: config.relatr?.relays?.join("\n") || "",
    openRankingProvider:
      config.openRanking?.provider || DEFAULT_OPEN_RANKING_PROVIDER_URL,
  };
}

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

export function configFromDraft(draft: SettingsDraft): Config {
  const enabledProviders = draft.providers
    .filter((p) => p.enabled)
    .map((p) => p.id);
  const isEnabled = (id: LookupProviderId) => enabledProviders.includes(id);

  const localRelays = lines(draft.localRelays);
  const relatrRelays = lines(draft.relatrRelays);
  const relatrPubkey = draft.relatrPubkey.trim();

  return {
    // An empty list falls back to the app's default local relay
    ...(localRelays.length > 0 ? { localRelays } : {}),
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
    lookupProviders:
      enabledProviders.length > 0 ? enabledProviders : DEFAULT_LOOKUP_PROVIDERS,
    blossomProxy: draft.blossomProxy.trim() || undefined,
    autoPinMedia: draft.autoPinMedia,
    autoTrustMedia: draft.autoTrustMedia,
  };
}
