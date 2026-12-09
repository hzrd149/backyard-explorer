import type { SyncRelayStatus } from "applesauce-loaders/loaders";
import { milestone, registerStatus } from "./Diagnostics";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import {
  DEFAULT_LOCAL_RELAYS,
  detectLocalBlossomProxy,
  getConfig,
  isAutoPinEnabled,
} from "./ConfigService";
import { type MediaCacheStats, SyncMediaCache } from "./SyncMediaCache";
import { getBlobInventory } from "./BlobInventory";
import {
  emptySyncState,
  loadSyncConfig,
  syncConfig$,
  loadSyncState,
  syncDestinations,
  saveSyncConfig,
  saveSyncState,
} from "./SyncConfig";
import {
  type AuthorPhase,
  CLAIMED,
  type MediaSink,
  STOPPED,
  syncAuthors,
  type SyncProgress,
} from "./SyncEngine";
import { configureSyncNostr } from "./SyncNostr";
import type { JsonValue } from "./storage/KvBackend";
import { KvMap } from "./storage/KvMap";
import {
  SYNC_HISTORY_KEY,
  SYNC_LEGACY_LAST_RUN_KEY,
  SYNC_MEMBERS_PREFIX,
} from "./storage/Keys";
import { loadLocalLists } from "./SyncLists";
import { loadStorageGroups, storageMap } from "./storage/StorageManager";
import {
  encodeListPointer,
  findSource,
  followsPointer,
  listPubkeys,
  parseListPointer,
  parseSourceInput,
  pointerKey,
  sourceKey,
} from "./SyncPointers";
import {
  defaultFollowsLabels,
  defaultListLabels,
  defaultPubkeyLabels,
  defaultSourceLabel,
} from "./SyncSources";
import type {
  AuthorSyncResult,
  AuthorSyncStatus,
  ListSource,
  SourceConfig,
  SyncAppConfig,
  SyncRunConfig,
  SyncState,
  SyncTarget,
} from "./SyncTypes";

// Sync's run history, cursors and results are used in full, so
// they are read in full, but only once Sync is opened or starts on its own
// (the app renders without them). The Sync screen shows its load screen
// meanwhile.
await loadStorageGroups(["sync", "sync-cursors", "sync-results"]);

const LOCK_NAME = "backyard-sync";
const MAX_LOG_LINES = 500;
/** Finished jobs kept in the history */
const MAX_HISTORY = 30;
/** Finished jobs kept with their full detail (relays, feed, results) this session */
const MAX_FINISHED_JOBS = 8;
/** Imported events kept per job for the live feed */
const FEED_SIZE = 60;
/** Characters of content kept per feed item */
const FEED_CONTENT = 240;
/** Errors kept per author in the stored results */
const MAX_STORED_ERRORS = 3;
/** How often counters that change per event are copied into the store */
const FLUSH_MS = 250;

export interface LogLine {
  time: number;
  message: string;
  /** The job that logged it */
  job?: string;
}

/** The author a job is syncing right now */
export interface CurrentAuthor extends SyncTarget {
  phase: AuthorPhase;
  since: number | null;
  existing?: number;
  relays?: number;
}

export type MediaProgress = MediaCacheStats;

export type RunOutcome = "success" | "partial" | "failed" | "stopped";

/** An event a job just copied to the local relays */
export interface FeedItem {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  /** The start of its content */
  content: string;
  /** When it was copied, in milliseconds */
  at: number;
}

/** What a job syncs: every source, one source, or keys that aren't tracked */
export type JobScope = "all" | "source" | "once";

export interface SyncJob {
  id: string;
  scope: JobScope;
  /** The source a "source" job syncs */
  sourceKey?: string;
  /** Keys a "once" job syncs */
  pubkeys?: string[];
  startedAt: number;
  finishedAt?: number;
  full: boolean;
  running: boolean;
  stopping: boolean;
  phase:
    "locking" | "preparing" | "resolving" | "syncing" | "finishing" | "done";
  outcome?: RunOutcome;
  error?: string;
  /** Authors in the job */
  authors: number;
  /** Authors finished, including skipped ones */
  done: number;
  current?: CurrentAuthor;
  /** The current author's source relays, by URL */
  relays: Record<string, SyncRelayStatus>;
  imported: number;
  publishFailures: number;
  results: Record<string, AuthorSyncResult>;
  media?: MediaProgress;
  /** Recently copied events, newest first */
  feed: FeedItem[];
}

/** A finished job, as kept in the history */
export interface JobSummary {
  id: string;
  scope: JobScope;
  sourceKey?: string;
  pubkeys?: string[];
  startedAt: number;
  finishedAt: number;
  full: boolean;
  outcome: RunOutcome;
  error?: string;
  authors: number;
  imported: number;
  counts: Record<AuthorSyncStatus, number>;
  media?: MediaProgress;
}

/** A tracked author's latest result from any job */
export interface AuthorRecord extends AuthorSyncResult {
  finishedAt: number;
}

export interface SyncStore {
  config: SyncAppConfig;
  state: SyncState;
  /** This session's jobs, newest first: every running one and a few finished */
  jobs: SyncJob[];
  /** Finished jobs, newest first, kept across reloads */
  history: JobSummary[];
  /** Each tracked author's latest result, by pubkey */
  authorResults: Record<string, AuthorRecord>;
  /**
   * List members by source key, read from the local relays and updated by
   * each run; null when the list couldn't be loaded, missing until known
   */
  listMembers: Record<string, string[] | null>;
  log: LogLine[];
  /** When the next automatic sync is due */
  nextAutoSync: number | null;
  /** Set when a job couldn't start because another tab is syncing */
  busyElsewhere: boolean;
}

/** A job's media cache: queues media as events sync, then drains at the end */
interface MediaRunner extends MediaSink {
  drain(): Promise<MediaProgress>;
  progress(): MediaProgress;
}

/** The local Blossom cache for a job, when one is configured or found */
async function createMediaRunner(
  log: (message: string) => void,
): Promise<MediaRunner | undefined> {
  const base = await detectLocalBlossomProxy();
  if (!base) return undefined;
  log(`Caching media in the Blossom cache at ${base}.`);
  const inventory = getBlobInventory(base);
  const filter = await inventory.load();
  if (filter)
    log(
      `Skipping media already in the cache's inventory (${filter.count} blobs).`,
    );
  return new SyncMediaCache(base, {
    log,
    pinUnhashed: isAutoPinEnabled(),
    inventory,
  });
}

/** Run history and the legacy last run, in the "sync" namespace */
const syncData = () => storageMap("sync");

function warnUnstored(what: string, cause: unknown): void {
  console.warn(`Couldn't store ${what}`, cause);
}

function writeHistory(history: JobSummary[]): void {
  try {
    syncData().setLarge(SYNC_HISTORY_KEY, history as unknown as JsonValue);
    // Run history replaces the single run older versions kept
    syncData().deleteLarge(SYNC_LEGACY_LAST_RUN_KEY);
  } catch (cause) {
    warnUnstored("the sync history", cause);
  }
}

/** One key per author in the "sync-results" namespace */
function writeAuthorResults(results: Record<string, AuthorRecord>): void {
  storageMap("sync-results").replaceAll(
    results as unknown as Record<string, JsonValue>,
  );
}

function loadAuthorResults(): Record<string, AuthorRecord> | null {
  const map = storageMap("sync-results");
  if (!map.size) return null;
  return Object.fromEntries(map.entries()) as unknown as Record<
    string,
    AuthorRecord
  >;
}

/**
 * Older versions kept each list's members in the "sync" namespace; lists now
 * live on the local relays, so those keys are dropped
 */
function dropStoredMembers(): void {
  const map = syncData();
  for (const key of map.keys())
    if (key.startsWith(SYNC_MEMBERS_PREFIX) && !KvMap.isPartKey(key))
      map.deleteLarge(key);
}

interface LegacyLastRun {
  startedAt: number;
  finishedAt: number;
  scope: string;
  full: boolean;
  outcome: RunOutcome;
  error?: string;
  imported: number;
  counts: Record<AuthorSyncStatus, number>;
  results: Record<string, AuthorSyncResult>;
  media?: MediaProgress;
}

/** History and results, migrating the single stored run of older versions */
function loadHistory(): Pick<SyncStore, "history" | "authorResults"> {
  const history =
    (syncData().getLarge(SYNC_HISTORY_KEY) as unknown as
      JobSummary[] | undefined) ?? null;
  const authorResults = loadAuthorResults();
  if (history && authorResults) return { history, authorResults };

  const legacy = syncData().getLarge(SYNC_LEGACY_LAST_RUN_KEY) as unknown as
    LegacyLastRun | undefined;
  if (!legacy)
    return { history: history ?? [], authorResults: authorResults ?? {} };
  return {
    history: history ?? [
      {
        id: `legacy-${legacy.startedAt}`,
        scope: legacy.scope === "all" ? "all" : "once",
        startedAt: legacy.startedAt,
        finishedAt: legacy.finishedAt,
        full: legacy.full,
        outcome: legacy.outcome,
        error: legacy.error,
        authors: Object.values(legacy.counts).reduce((a, b) => a + b, 0),
        imported: legacy.imported,
        counts: legacy.counts,
        media: legacy.media,
      },
    ],
    authorResults:
      authorResults ??
      Object.fromEntries(
        Object.entries(legacy.results).map(([pubkey, result]) => [
          pubkey,
          { ...result, finishedAt: legacy.finishedAt },
        ]),
      ),
  };
}

/** The sync options plus the app's local relays, which synced events go to */
function runConfig(config: SyncAppConfig): SyncRunConfig {
  return {
    ...config,
    destinations: syncDestinations(
      getConfig().localRelays ?? DEFAULT_LOCAL_RELAYS,
    ),
  };
}

/**
 * The cursors every job reads and writes. Jobs share this one object, so an
 * author one job finishes resumes from the new cursor in the next. The store
 * holds a copy for rendering.
 */
const liveState: SyncState = loadSyncState();

const [store, setStore] = createStore<SyncStore>({
  config: loadSyncConfig(),
  state: structuredClone(liveState),
  jobs: [],
  ...loadHistory(),
  listMembers: {},
  log: [],
  nextAutoSync: null,
  busyElsewhere: false,
});

/** The reactive sync dashboard state */
export const syncStore = store;

registerStatus(() => [
  {
    process: "auto-sync",
    stage: store.nextAutoSync
      ? `Scheduled for ${new Date(store.nextAutoSync).toLocaleTimeString()}`
      : !store.config.autoSyncMinutes
        ? "Disabled"
        : !store.config.sources.length
          ? "Waiting for sources"
          : "Waiting for sync to finish",
  },
  ...store.jobs
    .filter((job) => job.running)
    .map((job) => ({
      process: "sync",
      id: job.id,
      stage: job.stopping
        ? "stopping"
        : job.phase === "syncing"
          ? (job.current?.phase ?? "syncing")
          : job.phase,
      authorsFinished: `${job.done}/${job.authors}`,
      imported: job.imported,
      elapsedSeconds: Math.floor((Date.now() - job.startedAt) / 1000),
    })),
]);

/** Running jobs' stop switches, by job id */
const aborts = new Map<string, AbortController>();
/** Authors being synced right now, and the job syncing each */
const claims = new Map<string, string>();

function log(message: string, job?: string): void {
  setStore(
    "log",
    produce((lines) => {
      lines.push({ time: Date.now(), message, ...(job && { job }) });
      if (lines.length > MAX_LOG_LINES)
        lines.splice(0, lines.length - MAX_LOG_LINES);
    }),
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function saveState(): void {
  saveSyncState(liveState);
  setStore("state", reconcile(structuredClone(liveState)));
}

function updateJob(id: string, update: (job: SyncJob) => void): void {
  setStore("jobs", (job) => job.id === id, produce(update));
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

// ---- One lock across tabs ----

let lock: Promise<boolean> | undefined;
let releaseLock: (() => void) | undefined;

/**
 * Takes the cross-tab sync lock, held while any job in this tab runs, so two
 * tabs never sync at once. Resolves false when another tab holds it.
 */
function acquireLock(): Promise<boolean> {
  if (lock) return lock;
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return (lock = Promise.resolve(true));
  const attempt = new Promise<boolean>((resolve) => {
    locks
      .request(LOCK_NAME, { ifAvailable: true }, (held) => {
        if (!held) return resolve(false);
        resolve(true);
        return new Promise<void>((done) => (releaseLock = done));
      })
      .catch(() => resolve(false));
  });
  lock = attempt;
  void attempt.then((held) => {
    if (!held && lock === attempt) lock = undefined;
  });
  return attempt;
}

function releaseLockIfIdle(): void {
  if (store.jobs.some((job) => job.running)) return;
  releaseLock?.();
  releaseLock = undefined;
  lock = undefined;
}

// ---- Jobs ----

export interface StartOptions {
  /** Ignore cursors when fetching */
  full?: boolean;
  /** Sync one tracked source, by its key */
  sourceKey?: string;
  /** Sync keys once, without tracking them */
  pubkeys?: string[];
}

/** Whether any job is running in this tab */
export function isSyncing(): boolean {
  return store.jobs.some((job) => job.running);
}

/** The running job that syncs everything, or the given source */
export function runningJob(sourceKey?: string): SyncJob | undefined {
  return store.jobs.find(
    (job) =>
      job.running &&
      (sourceKey ? job.sourceKey === sourceKey : job.scope === "all"),
  );
}

let jobCount = 0;

/**
 * Starts a job alongside any already running. Syncing everything, or a source
 * that is already syncing, does nothing. Resolves when the job ends.
 */
export async function startSync(options: StartOptions = {}): Promise<void> {
  const scope: JobScope = options.sourceKey
    ? "source"
    : options.pubkeys?.length
      ? "once"
      : "all";
  if (scope !== "once" && runningJob(options.sourceKey)) return;
  if (
    options.sourceKey &&
    !store.config.sources.some((s) => sourceKey(s) === options.sourceKey)
  )
    return;

  const id = `${Date.now().toString(36)}-${++jobCount}`;
  milestone("sync", `${id} · checking cross-tab lock · scope=${scope}`);
  setStore(
    "jobs",
    produce((jobs) => {
      jobs.unshift({
        id,
        scope,
        sourceKey: options.sourceKey,
        pubkeys: options.pubkeys,
        startedAt: Date.now(),
        full: !!options.full,
        running: true,
        stopping: false,
        phase: "locking",
        authors: 0,
        done: 0,
        relays: {},
        imported: 0,
        publishFailures: 0,
        results: {},
        feed: [],
      });
      // Keep a few finished jobs' detail; running ones always stay
      let finished = 0;
      for (let i = 0; i < jobs.length; i++) {
        if (jobs[i].running) continue;
        if (++finished > MAX_FINISHED_JOBS) jobs.splice(i--, 1);
      }
    }),
  );
  setStore("busyElsewhere", false);

  if (!(await acquireLock())) {
    setStore("jobs", (jobs) => jobs.filter((job) => job.id !== id));
    setStore("busyElsewhere", true);
    log("Another tab is already syncing.");
    milestone("sync", `${id} · skipped: cross-tab lock unavailable`);
    return;
  }
  try {
    await runJob(id, scope, options);
  } finally {
    releaseLockIfIdle();
  }
}

/** Asks a job, or every job, to stop; finished authors keep their cursors */
export function stopSync(id?: string): void {
  for (const job of store.jobs) {
    if (!job.running || job.stopping || (id && job.id !== id)) continue;
    updateJob(job.id, (j) => (j.stopping = true));
    log("Stopping…", job.id);
    milestone("sync", `${job.id} · stop requested`);
    aborts.get(job.id)?.abort();
  }
}

/** Who a job is for, for log lines */
function jobName(scope: JobScope, options: StartOptions): string {
  if (scope === "all") return "all sources";
  if (scope === "once")
    return `${options.pubkeys!.length} ${options.pubkeys!.length === 1 ? "key" : "keys"} once`;
  const source = store.config.sources.find(
    (s) => sourceKey(s) === options.sourceKey,
  );
  return source?.label ?? "one source";
}

/** Kinds whose content is text worth previewing, unlike lists or ciphertext */
const READABLE_KINDS = new Set([
  1, 7, 20, 21, 22, 1068, 1111, 1222, 9802, 30023,
]);

function toFeedItem(event: NostrEvent): FeedItem {
  return {
    id: event.id,
    pubkey: event.pubkey,
    kind: event.kind,
    created_at: event.created_at,
    content: READABLE_KINDS.has(event.kind)
      ? event.content.slice(0, FEED_CONTENT)
      : "",
    at: Date.now(),
  };
}

async function runJob(
  id: string,
  scope: JobScope,
  options: StartOptions,
): Promise<void> {
  const jobLog = (line: string) => log(line, id);
  const base = runConfig(structuredClone(unwrap(store.config)));
  const config: SyncRunConfig =
    scope === "source"
      ? {
          ...base,
          sources: base.sources.filter(
            (s) => sourceKey(s) === options.sourceKey,
          ),
        }
      : base;

  const abort = new AbortController();
  aborts.set(id, abort);
  const signal = abort.signal;
  jobLog(
    `Syncing ${jobName(scope, options)}${options.full ? " (full resync)" : ""}.`,
  );

  // Publications arrive per event, so count them locally and copy them into
  // the store a few times a second
  let imported = 0;
  let publishFailures = 0;
  let feed: FeedItem[] = [];
  let resultsDirty = false;
  let media: MediaRunner | undefined;
  const flush = () => {
    const fresh = feed;
    feed = [];
    updateJob(id, (job) => {
      job.imported = imported;
      job.publishFailures = publishFailures;
      if (media) job.media = media.progress();
      if (fresh.length)
        job.feed = [...fresh.reverse(), ...job.feed].slice(0, FEED_SIZE);
    });
    if (resultsDirty) {
      resultsDirty = false;
      writeAuthorResults(unwrap(store.authorResults));
    }
  };
  const timer = setInterval(flush, FLUSH_MS);

  const onProgress = (progress: SyncProgress) => {
    switch (progress.type) {
      case "log":
        return jobLog(progress.message);
      case "list": {
        const key = sourceKey(progress.source);
        // A list that failed to load keeps the members it last had
        if (progress.pubkeys || !store.listMembers[key]) {
          setStore("listMembers", key, progress.pubkeys ?? null);
        }
        return;
      }
      case "plan":
        milestone("sync", `${id} · syncing ${progress.authors.length} authors`);
        return updateJob(id, (job) => {
          job.phase = "syncing";
          job.authors = progress.authors.length;
        });
      case "author": {
        const { author, phase, since, existing, relays } = progress;
        return updateJob(id, (job) => {
          // A new author starts with an empty relay table
          if (job.current?.pubkey !== author.pubkey) job.relays = {};
          job.current = {
            ...author,
            phase,
            since,
            ...(existing !== undefined && { existing }),
            ...(relays !== undefined && { relays }),
          };
        });
      }
      case "relay":
        return updateJob(
          id,
          (job) => (job.relays[progress.relay] = progress.status),
        );
      case "published":
        if (!progress.ok) {
          publishFailures++;
          return;
        }
        imported++;
        feed.push(toFeedItem(progress.event));
        if (feed.length > FEED_SIZE) feed.splice(0, feed.length - FEED_SIZE);
        return;
      case "result": {
        const result = {
          ...progress.result,
          errors: progress.result.errors.slice(0, MAX_STORED_ERRORS),
        };
        updateJob(id, (job) => {
          job.done++;
          job.results[result.pubkey] = {
            ...result,
            errors: [...progress.result.errors],
          };
        });
        // Remember tracked authors that actually ran
        const ran = !(
          result.status === "skipped" &&
          (result.errors[0] === STOPPED || result.errors[0] === CLAIMED)
        );
        const tracked =
          scope !== "once" || result.pubkey in liveState.lastSynced;
        if (ran && tracked) {
          setStore("authorResults", result.pubkey, {
            ...result,
            finishedAt: Date.now(),
          });
          resultsDirty = true;
        }
        return;
      }
    }
  };

  let results: AuthorSyncResult[] = [];
  let error: string | undefined;
  try {
    updateJob(id, (job) => (job.phase = "preparing"));
    milestone("sync", `${id} · checking media cache`);
    media = await createMediaRunner(jobLog).catch((cause) => {
      jobLog(`Media caching unavailable: ${message(cause)}`);
      return undefined;
    });
    if (media) updateJob(id, (job) => (job.media = media!.progress()));
    updateJob(id, (job) => (job.phase = "resolving"));
    milestone(
      "sync",
      `${id} · resolving sources · media cache=${media ? "enabled" : "unavailable"}`,
    );
    results = await syncAuthors(config, liveState, options.pubkeys ?? [], {
      full: options.full,
      signal,
      media,
      onProgress,
      onState: saveState,
      claim: (pubkey) => {
        const holder = claims.get(pubkey);
        if (holder && holder !== id) return false;
        claims.set(pubkey, id);
        return true;
      },
      release: (pubkey) => {
        if (claims.get(pubkey) === id) claims.delete(pubkey);
      },
    });
  } catch (cause) {
    error = message(cause);
    jobLog(`Sync failed: ${error}`);
  } finally {
    if (media) {
      updateJob(id, (job) => (job.phase = "finishing"));
      jobLog("Waiting for media caching to finish…");
      milestone("sync", `${id} · waiting for media caching to finish`);
      try {
        const stats = await media.drain();
        updateJob(id, (job) => (job.media = stats));
        jobLog(
          `Media: ${stats.cached} blobs cached, ${stats.pinned} URLs pinned` +
            (stats.failed ? `, ${stats.failed} failed` : "") +
            (stats.unverifiable
              ? `, ${stats.unverifiable} couldn't be read to pin`
              : "") +
            ".",
        );
      } catch (cause) {
        jobLog(`Media caching failed: ${message(cause)}`);
      }
    }
    clearInterval(timer);
    flush();
    aborts.delete(id);
  }

  const outcome = outcomeOf(results, signal.aborted, error);
  const finishedAt = Date.now();
  milestone(
    "sync",
    `${id} · ${outcome} · ${results.length} author results · ${imported} events imported · ${publishFailures} publish failures`,
    outcome === "failed" ? "error" : outcome === "partial" ? "warn" : "log",
  );
  updateJob(id, (job) => {
    job.current = undefined;
    job.running = false;
    job.stopping = false;
    job.phase = "done";
    job.finishedAt = finishedAt;
    job.outcome = outcome;
    job.error = error;
  });
  const counts: Record<AuthorSyncStatus, number> = {
    success: 0,
    partial: 0,
    failed: 0,
    skipped: 0,
  };
  for (const result of results) counts[result.status]++;
  jobLog(
    `Sync ${outcome === "stopped" ? "stopped" : "finished"}: ${imported} events imported; ` +
      `${counts.success} ok, ${counts.partial} partial, ${counts.failed} failed, ${counts.skipped} skipped.`,
  );

  // A complete sync of everything drops results for authors no longer tracked
  if (scope === "all" && outcome !== "stopped" && !error) {
    const current = new Set(results.map((result) => result.pubkey));
    setStore(
      "authorResults",
      reconcile(
        Object.fromEntries(
          Object.entries(unwrap(store.authorResults)).filter(([pubkey]) =>
            current.has(pubkey),
          ),
        ),
      ),
    );
    writeAuthorResults(unwrap(store.authorResults));
  }

  const job = store.jobs.find((j) => j.id === id);
  const summary: JobSummary = {
    id,
    scope,
    ...(options.sourceKey && { sourceKey: options.sourceKey }),
    ...(options.pubkeys && { pubkeys: options.pubkeys }),
    startedAt: job?.startedAt ?? finishedAt,
    finishedAt,
    full: !!options.full,
    outcome,
    error,
    authors: results.length,
    imported,
    counts,
    media: job?.media && { ...job.media },
  };
  setStore("history", (history) => [summary, ...history].slice(0, MAX_HISTORY));
  writeHistory(unwrap(store.history));
  if (scope === "all") scheduleAutoSync();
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
  saveSyncConfig({ ...unwrap(store.config), sources });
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

    saveSyncConfig({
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
  saveSyncConfig({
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
  saveSyncConfig({
    ...unwrap(store.config),
    sources: store.config.sources.map((s) => {
      if (sourceKey(s) !== key) return s;
      const { label: _, ...rest } = s;
      return text ? { ...rest, label: text } : rest;
    }),
  });
}

/** Syncs one source now, alongside anything else running */
export function syncSource(key: string, full = false): Promise<void> {
  return startSync({ sourceKey: key, full });
}

/** Forgets every cursor, so the next sync loads full histories again */
export function clearSyncCursors(): void {
  if (isSyncing()) throw new Error("Stop the running syncs first");
  Object.assign(liveState, emptySyncState());
  saveState();
  log("Cursors cleared.");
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
  const previous = store.nextAutoSync;
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = undefined;
  const minutes = store.config.autoSyncMinutes;
  if (!minutes || store.config.sources.length === 0) {
    setStore("nextAutoSync", null);
    if (previous) milestone("sync", "Automatic sync no longer scheduled");
    return;
  }
  const lastAll = store.history.find((job) => job.scope === "all");
  const last = Math.max(lastAll?.finishedAt ?? 0, lastAutoAttempt);
  const due = Math.max(Date.now() + 5_000, last + minutes * 60_000);
  setStore("nextAutoSync", due);
  if (due !== previous)
    milestone(
      "sync",
      `Next automatic sync: ${new Date(due).toLocaleTimeString()}`,
    );
  autoTimer = setTimeout(() => {
    autoTimer = undefined;
    setStore("nextAutoSync", null);
    // A sync of everything that's still going reschedules when it ends
    if (runningJob()) return;
    lastAutoAttempt = Date.now();
    void startSync().finally(scheduleAutoSync);
  }, due - Date.now());
}

/** List sources whose members are being read from the local relays */
const readingMembers = new Set<string>();

/** Show the members of lists not yet known, from their copies on the local relays */
async function readListMembers(config: SyncAppConfig): Promise<void> {
  const lists = config.sources.filter(
    (source): source is ListSource =>
      source.type === "list" &&
      store.listMembers[sourceKey(source)] === undefined &&
      !readingMembers.has(sourceKey(source)),
  );
  if (!lists.length) return;
  for (const source of lists) readingMembers.add(sourceKey(source));
  try {
    const events = await loadLocalLists(runConfig(config), lists);
    for (const source of lists) {
      const pointer = parseListPointer(source.pointer);
      const event = pointer && events.get(pointerKey(pointer));
      // A run may have reported the members meanwhile
      if (event && store.listMembers[sourceKey(source)] === undefined)
        setStore("listMembers", sourceKey(source), listPubkeys(event));
    }
  } catch (error) {
    console.warn("Couldn't read lists from the local relays", error);
  } finally {
    for (const source of lists) readingMembers.delete(sourceKey(source));
  }
}

dropStoredMembers();

syncConfig$.subscribe((config) => {
  setStore("config", reconcile(config));
  configureSyncNostr(runConfig(config));
  scheduleAutoSync();
  void readListMembers(config);
});
