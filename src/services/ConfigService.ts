import { BehaviorSubject, distinctUntilChanged, map } from "rxjs";
import type { NostrDBConfig } from "window.nostrdb.js/dist/interface";
import type { JsonValue } from "./storage/KvBackend";
import { PORTABLE_CONFIG_FIELDS, SETTINGS_CONFIG_KEY } from "./storage/Keys";
import { storageMap } from "./storage/StorageManager";

const CONFIG_STORAGE_KEY = "nostrdb-config";
const LOCAL_BLOSSOM_PROXY_URL = "http://localhost:24242";
const LOCAL_BLOSSOM_PROBE_TIMEOUT = 1_000;

/** Default local relay the app routes window.nostrdb requests to */
export const DEFAULT_LOCAL_RELAYS = ["ws://localhost:4869/"];

/** Relays asked for events and profiles the local relays don't have */
export const DEFAULT_LOOKUP_RELAYS = [
  "wss://purplepag.es/",
  "wss://indexer.coracle.social/",
  "wss://relay.ditto.pub/",
];

export const DEFAULT_NIP50_RELAY = "wss://relay.ditto.pub";
export const DEFAULT_OPEN_RANKING_PROVIDER_URL =
  "https://ranking.vertexlab.io/";
export const OPEN_RANKING_PROVIDER_URLS = [
  DEFAULT_OPEN_RANKING_PROVIDER_URL,
  "https://staging.brainstorm.world",
] as const;

/** Default Relatr server (ContextVM MCP over Nostr) and the relays to reach it */
export const RELATR_SERVER_PUBKEY =
  "750682303c9f0ddad75941b49edc9d46e3ed306b9ee3335338a21a3e404c5fa3";
export const RELATR_DEFAULT_RELAYS = ["wss://relay.contextvm.org"];

/** Ordered lookup providers used when the user has not configured any */
export const DEFAULT_LOOKUP_PROVIDERS: LookupProviderId[] = [
  "openranking",
  "nip50",
  "local",
];

export type LookupProviderId =
  "primal" | "local" | "nip50" | "relatr" | "openranking";

export type Config = Partial<NostrDBConfig> & {
  /** Relays the event loader asks once the local relays and relay hints come up empty */
  lookupRelays?: string[];
  blossomProxy?: string;
  corsProxyTemplate?: string;
  /** Pin and cache media without a hash the first time it loads (default on) */
  autoPinMedia?: boolean;
  /**
   * Pin media whose hash doesn't match without asking, when its server
   * answered successfully (default on)
   */
  autoTrustMedia?: boolean;
  /** Ordered array of lookup providers to try (in order) */
  lookupProviders?: LookupProviderId[];
  /** Primal lookup provider settings */
  primal?: { cache?: string };
  /** Simple remote NIP-50 relay lookup provider settings */
  nip50?: { relay?: string };
  /** Relatr (ContextVM MCP) lookup provider settings */
  relatr?: { pubkey?: string; relays?: string[] };
  /** Open Ranking lookup provider settings */
  openRanking?: { provider?: string };
};

let detectedBlossomProxy: string | undefined;

type PortableField = (typeof PORTABLE_CONFIG_FIELDS)[number];

function isPortable(field: string): field is PortableField {
  return (PORTABLE_CONFIG_FIELDS as readonly string[]).includes(field);
}

/** A config's portable fields, and the ones that stay in this browser */
function splitConfig(config: Config): [Config, Config] {
  const portable: Record<string, unknown> = {};
  const device: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(config)) {
    if (value === undefined) continue;
    (isPortable(field) ? portable : device)[field] = value;
  }
  return [portable as Config, device as Config];
}

/** The settings that stay in this browser: local relays and proxies */
function loadDeviceConfig(): Config {
  try {
    const stored = globalThis.localStorage?.getItem(CONFIG_STORAGE_KEY);
    if (stored) return splitConfig(JSON.parse(stored))[1];
  } catch (error) {
    console.error("Failed to load config from localStorage:", error);
  }
  return {};
}

/** The settings that follow the user, from the storage backend */
function loadPortableConfig(): Config {
  const stored = storageMap("settings").get(SETTINGS_CONFIG_KEY);
  return stored && typeof stored === "object" && !Array.isArray(stored)
    ? splitConfig(stored as Config)[0]
    : {};
}

/**
 * Load the configuration merged with app defaults: device settings from
 * localStorage, the rest from the storage backend (once it has loaded)
 */
export function loadConfig(): Config {
  const config = { ...loadPortableConfig(), ...loadDeviceConfig() };
  return {
    ...config,
    localRelays: config.localRelays ?? DEFAULT_LOCAL_RELAYS,
    lookupProviders: config.lookupProviders ?? DEFAULT_LOOKUP_PROVIDERS,
  };
}

/** Save configuration: device settings to localStorage, the rest to the storage backend */
export function saveConfig(config: Config): void {
  const [portable, device] = splitConfig(config);
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(device));
  try {
    storageMap("settings").set(SETTINGS_CONFIG_KEY, portable as JsonValue);
  } catch (error) {
    console.error("Failed to save settings:", error);
  }
}

const configSubject = new BehaviorSubject<Config>(loadConfig());
export const config$ = configSubject.asObservable();
if (typeof window !== "undefined") window.nostrdbConfig = configSubject.value;

function relays$(key: "localRelays" | "lookupRelays", defaults: string[]) {
  return config$.pipe(
    map((config) => config[key] ?? defaults),
    distinctUntilChanged(
      (a, b) => a.length === b.length && a.every((url, i) => url === b[i]),
    ),
  );
}

export const localRelays$ = relays$("localRelays", DEFAULT_LOCAL_RELAYS);
export const lookupRelays$ = relays$("lookupRelays", DEFAULT_LOOKUP_RELAYS);

export function getConfig(): Config {
  return configSubject.value;
}

export function getLookupProviders(): LookupProviderId[] {
  return getConfig().lookupProviders ?? DEFAULT_LOOKUP_PROVIDERS;
}

function applyConfig(config: Config): void {
  const removedProxy = getConfig().blossomProxy && !config.blossomProxy;
  window.nostrdbConfig = config;
  configSubject.next(config);
  if (removedProxy) void detectLocalBlossomProxy();
}

// Settings changed on another device, found after the app started
storageMap("settings").onRefresh((keys) => {
  if (keys.includes(SETTINGS_CONFIG_KEY)) applyConfig(loadConfig());
});

export function updateConfig(updates: Config): void {
  const config = { ...getConfig(), ...updates };
  saveConfig(config);
  applyConfig(config);
}

export function resetConfig(): void {
  localStorage.removeItem(CONFIG_STORAGE_KEY);
  storageMap("settings").delete(SETTINGS_CONFIG_KEY);
  applyConfig(loadConfig());
}

/** Get Blossom proxy URL from configuration */
export function getBlossomProxyUrl(): string | undefined {
  const config = getConfig();
  return config.blossomProxy || detectedBlossomProxy;
}

/** The Blossom proxy found on localhost at startup, if any */
export function getDetectedBlossomProxy(): string | undefined {
  return detectedBlossomProxy;
}

/** Whether media without a hash is pinned to its hash when it first loads */
export function isAutoPinEnabled(): boolean {
  return getConfig().autoPinMedia !== false;
}

/** Whether media that doesn't match its hash is pinned without asking */
export function isAutoTrustEnabled(): boolean {
  return getConfig().autoTrustMedia !== false;
}

/** Detect the conventional local Blossom server unless the user configured one. */
export async function detectLocalBlossomProxy(): Promise<string | undefined> {
  const configuredProxy = getConfig().blossomProxy;
  if (configuredProxy) return configuredProxy;

  const controller = new AbortController();
  const timeout = window.setTimeout(
    () => controller.abort(),
    LOCAL_BLOSSOM_PROBE_TIMEOUT,
  );

  try {
    await fetch(LOCAL_BLOSSOM_PROXY_URL, {
      cache: "no-store",
      credentials: "omit",
      mode: "no-cors",
      signal: controller.signal,
    });
    detectedBlossomProxy = LOCAL_BLOSSOM_PROXY_URL;
  } catch {
    detectedBlossomProxy = undefined;
  } finally {
    window.clearTimeout(timeout);
  }

  return detectedBlossomProxy;
}
