import type { SyncRelayStatus } from "applesauce-loaders/loaders";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import {
  detectLocalBlossomProxy,
  getConfig,
  isAutoPinEnabled,
} from "./ConfigService";
import { type MediaCacheStats, SyncMediaCache } from "./SyncMediaCache";
import {
  defaultSyncConfig,
  loadSyncConfig,
  loadSyncState,
  parseSyncConfig,
  parseSyncState,
  saveSyncConfig,
  saveSyncState,
} from "./SyncConfig";
import {
  type MediaSink,
  type SyncBatch,
  syncAuthors,
  type SyncProgress,
} from "./SyncEngine";
import { configureSyncNostr } from "./SyncNostr";
import {
  encodeListPointer,
  findSource,
  followsPointer,
  listPubkeys,
  parseListPointer,
  parseSourceInput,
  sourceKey,
} from "./SyncPointers";
import {
  defaultFollowsLabels,
  defaultListLabels,
  defaultPubkeyLabels,
  defaultSourceLabel,
  fetchListEvent,
} from "./SyncSources";
import type {
  AuthorSyncResult,
  AuthorSyncStatus,
  SourceConfig,
  SyncAppConfig,
  SyncState,
} from "./SyncTypes";

const LAST_RUN_STORAGE_KEY = "sync-last-run";
const LOCK_NAME = "backyard-sync";
const MAX_LOG_LINES = 500;
/** Errors kept per author in the stored last-run summary */
const MAX_STORED_ERRORS = 3;
/** How often counters that change per event are copied into the store */
const FLUSH_MS = 250;

export interface LogLine {
  time: number;
  message: string;
}

export interface BatchProgress {
  since: number | null;
  authors: number;
  phase: "pending" | "discovering" | "inventory" | "syncing" | "done";
  existing?: number;
  relays?: number;
}

export interface RelayProgress {
  batch: number;
  relay: string;
  authors: number;
  status: SyncRelayStatus;
}

export type MediaProgress = MediaCacheStats;

export type RunOutcome = "success" | "partial" | "failed" | "stopped";

export interface SyncRun {
  startedAt: number;
  finishedAt?: number;
  /** "all" tracked sources, a "subset" of them, or a one-off key */
  scope: "all" | "subset" | "once";
  full: boolean;
  running: boolean;
  stopping: boolean;
  phase: "resolving" | "syncing" | "finishing" | "done";
  outcome?: RunOutcome;
  error?: string;
  authors: number;
  batches: BatchProgress[];
  /** Keyed by `${batch} ${relay}` */
  relays: Record<string, RelayProgress>;
  imported: number;
  publishFailures: number;
  results: Record<string, AuthorSyncResult>;
  media?: MediaProgress;
}

export interface LastRunSummary {
  startedAt: number;
  finishedAt: number;
  scope: SyncRun["scope"];
  full: boolean;
  outcome: RunOutcome;
  error?: string;
  imported: number;
  counts: Record<AuthorSyncStatus, number>;
  /** Tracked authors' latest results, by pubkey */
  results: Record<string, AuthorSyncResult>;
  media?: MediaProgress;
}

export interface SyncStore {
  config: SyncAppConfig;
  state: SyncState;
  run: SyncRun | null;
  lastRun: LastRunSummary | null;
  /** List member counts from the latest resolution, by list pointer; null when it couldn't load */
  listMembers: Record<string, number | null>;
  log: LogLine[];
  /** When the next automatic sync is due */
  nextAutoSync: number | null;
  /** Set when "Sync now" found another tab already syncing */
  busyElsewhere: boolean;
}

/** A run's media cache: queues media as events sync, then drains at the end */
interface MediaRunner extends MediaSink {
  drain(): Promise<MediaProgress>;
  progress(): MediaProgress;
}

/** The local Blossom cache for a run, when one is configured or found */
async function createMediaRunner(): Promise<MediaRunner | undefined> {
  const base = await detectLocalBlossomProxy();
  if (!base) return undefined;
  log(`Caching media in the Blossom cache at ${base}.`);
  return new SyncMediaCache(base, { log, pinUnhashed: isAutoPinEnabled() });
}

function loadLastRun(): LastRunSummary | null {
  try {
    const stored = localStorage.getItem(LAST_RUN_STORAGE_KEY);
    return stored ? (JSON.parse(stored) as LastRunSummary) : null;
  } catch {
    return null;
  }
}

function defaultDestination(): string | undefined {
  return getConfig().localRelays?.[0];
}

const [store, setStore] = createStore<SyncStore>({
  config: loadSyncConfig(defaultDestination()),
  state: loadSyncState(),
  run: null,
  lastRun: loadLastRun(),
  listMembers: {},
  log: [],
  nextAutoSync: null,
  busyElsewhere: false,
});
configureSyncNostr(store.config);

/** The reactive sync dashboard state */
export const syncStore = store;

let abort: AbortController | undefined;

function log(message: string): void {
  setStore(
    "log",
    produce((lines) => {
      lines.push({ time: Date.now(), message });
      if (lines.length > MAX_LOG_LINES)
        lines.splice(0, lines.length - MAX_LOG_LINES);
    }),
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setConfig(config: SyncAppConfig): void {
  const saved = saveSyncConfig(config);
  setStore("config", reconcile(saved));
  configureSyncNostr(saved);
  scheduleAutoSync();
}

/** Validates and saves new settings; throws with the first problem found */
export function updateSyncConfig(config: SyncAppConfig): void {
  setConfig(parseSyncConfig(config));
}

function saveState(state: SyncState): void {
  saveSyncState(state);
  setStore("state", reconcile(structuredClone(state)));
}

function batchProgress(batches: SyncBatch[]): BatchProgress[] {
  return batches.map((batch) => ({
    since: batch.since,
    authors: batch.authors.length,
    phase: "pending",
  }));
}

function outcomeOf(
  results: AuthorSyncResult[],
  stopped: boolean,
  error?: string,
): RunOutcome {
  if (stopped) return "stopped";
  if (error) return "failed";
  if (results.some((result) => result.status === "failed")) {
    return results.some((result) => result.status !== "failed")
      ? "partial"
      : "failed";
  }
  return results.some((result) => result.status === "partial")
    ? "partial"
    : "success";
}

export interface StartOptions {
  /** Ignore cursors when fetching */
  full?: boolean;
  /** Sync only these pubkeys; untracked ones get a one-off full sync */
  pubkeys?: string[];
}

/** Whether a run is in progress in this tab */
export function isSyncing(): boolean {
  return !!store.run?.running;
}

/**
 * Starts a sync unless one is already running here or in another tab.
 * Resolves when the run ends.
 */
export async function startSync(options: StartOptions = {}): Promise<void> {
  if (isSyncing()) return;
  setStore("busyElsewhere", false);
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return runSync(options);
  await locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
    if (!lock) {
      setStore("busyElsewhere", true);
      log("Another tab is already syncing.");
      return;
    }
    await runSync(options);
  });
}

/** Asks the running sync to stop; finished batches keep their cursors */
export function stopSync(): void {
  if (!store.run?.running || store.run.stopping) return;
  setStore("run", "stopping", true);
  log("Stopping…");
  abort?.abort();
}

async function runSync(options: StartOptions): Promise<void> {
  const config = structuredClone(unwrap(store.config));
  const state = structuredClone(unwrap(store.state));
  const tracked = new Set(
    config.sources.flatMap((source) =>
      source.type === "pubkey" ? [source.pubkey] : [],
    ),
  );
  const scope: SyncRun["scope"] = !options.pubkeys?.length
    ? "all"
    : options.pubkeys.every((pubkey) => tracked.has(pubkey))
      ? "subset"
      : "once";

  abort = new AbortController();
  const signal = abort.signal;
  setStore("run", {
    startedAt: Date.now(),
    scope,
    full: !!options.full,
    running: true,
    stopping: false,
    phase: "resolving",
    authors: 0,
    batches: [],
    relays: {},
    imported: 0,
    publishFailures: 0,
    results: {},
  });
  log(
    `Sync started${options.full ? " (full resync)" : ""}` +
      (options.pubkeys?.length
        ? ` for ${options.pubkeys.length} ${options.pubkeys.length === 1 ? "key" : "keys"}`
        : ""),
  );

  // Publications arrive per event, so count them locally and copy them into
  // the store a few times a second
  let imported = 0;
  let publishFailures = 0;
  let media: MediaRunner | undefined;
  const flush = () => {
    setStore("run", "imported", imported);
    setStore("run", "publishFailures", publishFailures);
    if (media) setStore("run", "media", media.progress());
  };
  const timer = setInterval(flush, FLUSH_MS);

  const onProgress = (progress: SyncProgress) => {
    switch (progress.type) {
      case "log":
        return log(progress.message);
      case "list":
        return setStore(
          "listMembers",
          sourceKey(progress.source),
          progress.members ?? null,
        );
      case "plan":
        setStore("run", "phase", "syncing");
        setStore("run", "authors", progress.authors);
        return setStore("run", "batches", batchProgress(progress.batches));
      case "batch":
        return setStore("run", "batches", progress.index, (batch) => ({
          ...batch,
          phase: progress.phase,
          ...(progress.existing !== undefined && {
            existing: progress.existing,
          }),
          ...(progress.relays !== undefined && { relays: progress.relays }),
        }));
      case "relay":
        return setStore(
          "run",
          "relays",
          `${progress.batch} ${progress.relay}`,
          {
            batch: progress.batch,
            relay: progress.relay,
            authors: progress.authors,
            status: progress.status,
          },
        );
      case "published":
        if (progress.ok) imported++;
        else publishFailures++;
        return;
      case "results":
        return setStore(
          "run",
          "results",
          produce((results) => {
            for (const result of progress.results)
              results[result.pubkey] = result;
          }),
        );
    }
  };

  let results: AuthorSyncResult[] = [];
  let error: string | undefined;
  try {
    media = await createMediaRunner().catch((cause) => {
      log(`Media caching unavailable: ${message(cause)}`);
      return undefined;
    });
    if (media) setStore("run", "media", media.progress());
    results = await syncAuthors(config, state, options.pubkeys ?? [], {
      full: options.full,
      signal,
      media,
      onProgress,
      onState: saveState,
    });
  } catch (cause) {
    error = message(cause);
    log(`Sync failed: ${error}`);
  } finally {
    if (media) {
      setStore("run", "phase", "finishing");
      log("Waiting for media caching to finish…");
      try {
        const stats = await media.drain();
        setStore("run", "media", stats);
        log(
          `Media: ${stats.cached} blobs cached, ${stats.pinned} URLs pinned` +
            (stats.failed ? `, ${stats.failed} failed` : "") +
            (stats.unverifiable
              ? `, ${stats.unverifiable} couldn't be read to pin`
              : "") +
            ".",
        );
      } catch (cause) {
        log(`Media caching failed: ${message(cause)}`);
      }
    }
    clearInterval(timer);
    flush();
  }

  const outcome = outcomeOf(results, signal.aborted, error);
  const finishedAt = Date.now();
  setStore("run", {
    running: false,
    stopping: false,
    phase: "done",
    finishedAt,
    outcome,
    error,
  });
  const counts: Record<AuthorSyncStatus, number> = {
    success: 0,
    partial: 0,
    failed: 0,
    skipped: 0,
  };
  for (const result of results) counts[result.status]++;
  log(
    `Sync ${outcome === "stopped" ? "stopped" : "finished"}: ${imported} events imported; ` +
      `${counts.success} ok, ${counts.partial} partial, ${counts.failed} failed, ${counts.skipped} skipped.`,
  );

  // One-off keys aren't tracked, so only tracked results are remembered
  const previous = store.lastRun?.results ?? {};
  const remembered: Record<string, AuthorSyncResult> =
    scope === "all" ? {} : { ...previous };
  for (const result of results) {
    if (scope === "once" && !(result.pubkey in state.cursors)) continue;
    remembered[result.pubkey] = {
      ...result,
      errors: result.errors.slice(0, MAX_STORED_ERRORS),
    };
  }
  const summary: LastRunSummary = {
    startedAt: store.run!.startedAt,
    finishedAt,
    scope,
    full: !!options.full,
    outcome,
    error,
    imported,
    counts,
    results: remembered,
    media: store.run?.media,
  };
  setStore("lastRun", summary);
  try {
    localStorage.setItem(LAST_RUN_STORAGE_KEY, JSON.stringify(summary));
  } catch (cause) {
    log(`Couldn't store the run summary: ${message(cause)}`);
  }
  abort = undefined;
  scheduleAutoSync();
}

// ---- Sources ----

export interface AddSourcesOptions {
  label?: string;
  /** Track each key's kind-3 follow list instead of the key itself */
  follows?: boolean;
}

export interface AddSourcesResult {
  added: SourceConfig[];
  /** Inputs already tracked */
  existing: string[];
  /** Inputs that couldn't be used, with the reason */
  invalid: { input: string; reason: string }[];
}

/**
 * Tracks keys, NIP-05 identifiers or list pointers, separated by whitespace
 * or commas, labelling them from relays unless a label is given
 */
export async function addSources(
  text: string,
  options: AddSourcesOptions = {},
): Promise<AddSourcesResult> {
  const inputs = [
    ...new Set(text.split(/[\s,]+/).filter((input) => input.trim())),
  ];
  const result: AddSourcesResult = { added: [], existing: [], invalid: [] };
  if (options.label && inputs.length > 1)
    throw new Error("A label can only be given when adding one source");

  const parsed = await Promise.all(
    inputs.map(async (input) => {
      try {
        const source = await parseSourceInput(input);
        if (!source)
          return {
            input,
            error: "not a public key, NIP-05 identifier or list pointer",
          };
        if (options.follows) {
          if (source.type !== "pubkey")
            return { input, error: "follows need a public key, not a list" };
          return {
            input,
            source: {
              type: "list",
              pointer: encodeListPointer(followsPointer(source.pubkey)),
            } as SourceConfig,
          };
        }
        return { input, source };
      } catch (error) {
        return { input, error: message(error) };
      }
    }),
  );

  const sources = [...store.config.sources];
  for (const { input, source, error } of parsed) {
    if (!source) {
      result.invalid.push({ input, reason: error ?? "invalid" });
      continue;
    }
    if (findSource(sources, input, source) !== -1) {
      result.existing.push(input);
      continue;
    }
    sources.push(
      options.label ? { ...source, label: options.label.trim() } : source,
    );
    result.added.push(source);
  }
  if (result.added.length === 0) return result;
  setConfig({ ...unwrap(store.config), sources });
  log(
    `Added ${result.added.length} ${result.added.length === 1 ? "source" : "sources"}.`,
  );

  if (!options.label) void labelSources(result.added, options.follows);
  return result;
}

/** Fills in labels for freshly added sources from their profiles and lists */
async function labelSources(
  added: SourceConfig[],
  follows?: boolean,
): Promise<void> {
  try {
    const labels = new Map<string, string>();
    const pubkeys = added.flatMap((s) =>
      s.type === "pubkey" ? [s.pubkey] : [],
    );
    const lists = added.flatMap((s) => (s.type === "list" ? [s] : []));
    for (const [pubkey, label] of await defaultPubkeyLabels(pubkeys))
      labels.set(`pubkey:${pubkey}`, label);

    if (follows) {
      const authors = lists.flatMap((s) => {
        const pointer = parseListPointer(s.pointer);
        return pointer && "pubkey" in pointer ? [pointer.pubkey] : [];
      });
      const named = await defaultFollowsLabels(authors);
      for (const source of lists) {
        const pointer = parseListPointer(source.pointer);
        const label =
          pointer && "pubkey" in pointer
            ? named.get(pointer.pubkey)
            : undefined;
        if (label) labels.set(sourceKey(source), label);
      }
    } else {
      const pointers = lists.flatMap((s) => {
        const pointer = parseListPointer(s.pointer);
        return pointer ? [pointer] : [];
      });
      for (const [key, label] of await defaultListLabels(pointers))
        labels.set(`list:${key}`, label);
    }
    if (labels.size === 0) return;

    setConfig({
      ...unwrap(store.config),
      sources: store.config.sources.map((source) => {
        const label = labels.get(sourceKey(source));
        return label && !source.label ? { ...source, label } : source;
      }),
    });
  } catch (error) {
    log(`Couldn't load names from relays: ${message(error)}`);
  }
}

/** Stops tracking a source; cursors are kept for anything else tracking its keys */
export function removeSource(key: string): void {
  setConfig({
    ...unwrap(store.config),
    sources: store.config.sources.filter((source) => sourceKey(source) !== key),
  });
}

/** Sets a source's label, or refetches the default when none is given */
export async function relabelSource(
  key: string,
  label?: string,
): Promise<void> {
  const source = store.config.sources.find((s) => sourceKey(s) === key);
  if (!source) return;
  const text = label?.trim() || (await defaultSourceLabel(source));
  setConfig({
    ...unwrap(store.config),
    sources: store.config.sources.map((s) => {
      if (sourceKey(s) !== key) return s;
      const { label: _, ...rest } = s;
      return text ? { ...rest, label: text } : rest;
    }),
  });
}

/**
 * Syncs one source now: a key on its own, or a list's current members.
 * Throws when a list can't be loaded.
 */
export async function syncSource(key: string, full = false): Promise<void> {
  const source = store.config.sources.find((s) => sourceKey(s) === key);
  if (!source) return;
  if (source.type === "pubkey")
    return startSync({ pubkeys: [source.pubkey], full });

  const pointer = parseListPointer(source.pointer);
  const event = pointer && (await fetchListEvent(pointer));
  if (!event) throw new Error("The list couldn't be found on any relay");
  const pubkeys = listPubkeys(event);
  setStore("listMembers", key, pubkeys.length);
  if (pubkeys.length === 0) throw new Error("The list has no members");
  return startSync({ pubkeys, full });
}

// ---- CLI files ----

function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Downloads the config as a `nostr-sync.json` the CLI can use */
export function exportSyncConfig(): void {
  const config = {
    ...unwrap(store.config),
    stateFile: "nostr-sync.state.json",
    pinsFile: "media-pins.csv",
  };
  download(
    "nostr-sync.json",
    `${JSON.stringify(config, null, 2)}\n`,
    "application/json",
  );
}

/** Downloads the cursors as a `nostr-sync.state.json` the CLI can use */
export function exportSyncState(): void {
  download(
    "nostr-sync.state.json",
    `${JSON.stringify(unwrap(store.state), null, 2)}\n`,
    "application/json",
  );
}

/**
 * Replaces the settings and sources with a CLI `nostr-sync.json` (or a
 * dashboard export). Dashboard-only settings are kept.
 */
export function importSyncConfig(text: string): number {
  const raw: unknown = JSON.parse(text);
  const imported = parseSyncConfig(raw);
  const fromCli =
    !!raw && typeof raw === "object" && !("autoSyncMinutes" in raw);
  setConfig({
    ...imported,
    ...(fromCli && {
      autoSyncMinutes: store.config.autoSyncMinutes,
      relayAuth: store.config.relayAuth,
    }),
  });
  log(`Imported settings and ${imported.sources.length} sources.`);
  return imported.sources.length;
}

/**
 * Merges a CLI `nostr-sync.state.json`, keeping the later cursor for each key
 * so cursors never move backwards
 */
export function importSyncState(text: string): number {
  const imported = parseSyncState(JSON.parse(text));
  const state = structuredClone(unwrap(store.state));
  let changed = 0;
  for (const [pubkey, cursor] of Object.entries(imported.cursors)) {
    const current = state.cursors[pubkey] ?? null;
    if (cursor !== null && (current === null || cursor > current)) {
      state.cursors[pubkey] = cursor;
      changed++;
    } else if (!(pubkey in state.cursors)) {
      state.cursors[pubkey] = cursor;
    }
  }
  saveState(state);
  log(`Imported cursors: ${changed} advanced.`);
  return changed;
}

/** Forgets every cursor, so the next sync loads full histories again */
export function clearSyncCursors(): void {
  saveState({ version: 1, cursors: {} });
  log("Cursors cleared.");
}

/** Restores the default settings, keeping sources */
export function resetSyncSettings(): void {
  setConfig({
    ...defaultSyncConfig(defaultDestination()),
    sources: store.config.sources,
  });
}

// ---- Automatic sync ----

let autoTimer: ReturnType<typeof setTimeout> | undefined;
/** When an automatic sync last tried to start, even if another tab was busy */
let lastAutoAttempt = 0;

/**
 * Schedules the next automatic sync from the configured interval, counting
 * from the end of the last run. Does nothing when automatic sync is off.
 */
export function scheduleAutoSync(): void {
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = undefined;
  const minutes = store.config.autoSyncMinutes;
  if (!minutes || store.config.sources.length === 0) {
    setStore("nextAutoSync", null);
    return;
  }
  const last = Math.max(store.lastRun?.finishedAt ?? 0, lastAutoAttempt);
  const due = Math.max(Date.now() + 5_000, last + minutes * 60_000);
  setStore("nextAutoSync", due);
  autoTimer = setTimeout(() => {
    autoTimer = undefined;
    if (isSyncing()) return;
    lastAutoAttempt = Date.now();
    void startSync().finally(scheduleAutoSync);
  }, due - Date.now());
}
