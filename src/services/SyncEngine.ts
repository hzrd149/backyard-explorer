import { EventStore } from "applesauce-core";
import {
  createOutboxMap,
  getOutboxes,
  kinds,
  matchFilter,
  type ProfilePointer,
  relaySet,
  selectOptimalRelays,
  unixNow,
  verifyEvent,
} from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import {
  createSyncLoader,
  type SyncLoader,
  type SyncLoaderPool,
  type SyncLoaderStatus,
  type SyncRelayStatus,
} from "applesauce-loaders/loaders";
import {
  defer,
  from,
  lastValueFrom,
  map,
  merge,
  mergeMap,
  Observable,
  share,
  takeLast,
  takeUntil,
  toArray,
} from "rxjs";
import { relayAuthOptions, syncEventStore, syncPool } from "./SyncNostr";
import { resolveTargets } from "./SyncSources";
import type {
  AuthorSyncResult,
  ListSource,
  SyncAppConfig,
  SyncRunConfig,
  SyncState,
  SyncTarget,
  SyncTuning,
} from "./SyncTypes";

/** Something that mirrors the media an event references, e.g. a Blossom cache */
export interface MediaSink {
  enqueue(event: NostrEvent): void;
}

/** Progress reported while a sync runs */
export type SyncProgress =
  | { type: "log"; message: string }
  | { type: "list"; source: ListSource; members: number | undefined }
  | { type: "plan"; authors: number; batches: SyncBatch[] }
  | {
      type: "batch";
      index: number;
      phase: "discovering" | "inventory" | "syncing" | "done";
      /** Events already on the local relays, once the inventory is loaded */
      existing?: number;
      /** Source relays planned for the batch */
      relays?: number;
    }
  | {
      type: "relay";
      batch: number;
      relay: string;
      authors: number;
      status: SyncRelayStatus;
    }
  | { type: "published"; pubkey: string; ok: boolean }
  | { type: "results"; batch: number; results: AuthorSyncResult[] };

export interface SyncOptions {
  /** Ignore cursors when fetching; stored cursors never move backwards */
  full?: boolean;
  /** Overrides {@link SyncTuning.authorConcurrency} */
  authorConcurrency?: number;
  /** Stops the run: unstarted batches are skipped, running ones wind down */
  signal?: AbortSignal;
  /** Mirrors media from local relay inventory and published events */
  media?: MediaSink;
  onProgress?: (progress: SyncProgress) => void;
  /** Called with the updated state after each batch, to persist cursors */
  onState?: (state: SyncState) => void;
}

interface LoadResult {
  events: NostrEvent[];
  status: SyncLoaderStatus;
}

/** A group of authors synced together with one shared filter */
export interface SyncBatch {
  /** The inclusive lower bound shared by the batch, or null for a full history load */
  since: number | null;
  authors: SyncTarget[];
}

/** One source relay and the authors whose events are loaded from it */
export interface RelayTask {
  relay: string;
  authors: string[];
}

export const STOPPED = "Stopped before finishing";

function name(author: SyncTarget): string {
  return author.label
    ? `${author.label} (${author.pubkey.slice(0, 12)}...)`
    : `${author.pubkey.slice(0, 12)}...`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function archiveStore(): EventStore {
  return new EventStore({
    keepDeleted: true,
    keepExpired: true,
    keepOldVersions: true,
    verifyEvent,
  });
}

/** Emits once the signal aborts (immediately if it already has) */
function aborted(signal?: AbortSignal): Observable<void> {
  return new Observable<void>((subscriber) => {
    if (!signal) return;
    const abort = () => subscriber.next();
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    return () => signal.removeEventListener("abort", abort);
  });
}

export function shouldPublishEvent(
  event: NostrEvent,
  filter: Filter,
  excludedKinds: number[],
  localIds: Set<string>,
): boolean {
  return (
    !localIds.has(event.id) &&
    matchFilter(filter, event) &&
    !excludedKinds.includes(event.kind)
  );
}

/**
 * The new cursor after a batch: the latest imported timestamp, but never past
 * an earlier failed publication, so resuming inclusively retries it
 */
export function advanceCursor(
  cursor: number | null,
  importedTimestamps: number[],
  failedTimestamps: number[],
): number | null {
  if (importedTimestamps.length === 0) return cursor;
  const latest = Math.max(cursor ?? 0, ...importedTimestamps);
  return failedTimestamps.length > 0
    ? Math.max(cursor ?? 0, Math.min(latest, ...failedTimestamps))
    : latest;
}

function relayErrors(status: SyncLoaderStatus): string[] {
  return Object.values(status.relays)
    .filter((relay) => relay.state === "error" || relay.state === "skipped")
    .map(
      (relay) =>
        `${relay.relay}: ${
          relay.error?.message ??
          (relay.state === "skipped"
            ? "relay skipped as unhealthy"
            : "relay failed")
        }`,
    );
}

/**
 * The second a relay couldn't page through completely, because more events
 * share it than one page holds. Only paginated REQ loads report this.
 */
export function incompleteBoundary(
  status: SyncLoaderStatus,
): number | undefined {
  const boundaries = Object.values(status.relays).flatMap((relay) =>
    relay.incomplete ? [relay.incomplete.timestamp] : [],
  );
  return boundaries.length ? Math.min(...boundaries) : undefined;
}

function loadRequest(config: SyncAppConfig, relays: string[], filter: Filter) {
  return {
    relays,
    filter,
    limit: config.sync.pageSize,
    timeout: config.sync.timeoutMs,
    concurrency: config.sync.relayConcurrency,
    ...relayAuthOptions(config),
  };
}

export async function runLoader(
  pool: SyncLoaderPool,
  store: EventStore,
  relays: string[],
  filter: Filter,
  config: SyncAppConfig,
  signal?: AbortSignal,
): Promise<LoadResult> {
  const loader = createSyncLoader({ eventStore: store, pool });
  const { events$, status$ } = loader(loadRequest(config, relays, filter));
  const stop$ = aborted(signal);
  const [events, status] = await Promise.all([
    lastValueFrom(events$.pipe(takeUntil(stop$), toArray()), {
      defaultValue: [],
    }),
    lastValueFrom(status$.pipe(takeUntil(stop$)), {
      defaultValue: { relays: {}, loaded: 0, done: false },
    }),
  ]);
  return { events, status };
}

const DAY = 24 * 60 * 60;
/** Cursor ages that split authors into cohorts, so one stale cursor can't widen a recent cohort's window */
const COHORT_AGES = [DAY, 7 * DAY, 30 * DAY, 365 * DAY];

/**
 * Groups authors into batches that share one filter. Authors are bucketed by
 * cursor age and each bucket uses its oldest cursor, which keeps every
 * author's inclusive resume point while bounding over-fetching. Authors
 * without a cursor form a full-history cohort. Each cohort is split into
 * batches of at most `batchSize`.
 */
export function planBatches(
  authors: SyncTarget[],
  sinceOf: (pubkey: string) => number | null,
  batchSize: number,
  now = unixNow(),
): SyncBatch[] {
  const cohorts = new Map<number, SyncBatch>();
  for (const author of authors) {
    const since = sinceOf(author.pubkey);
    const age =
      since === null
        ? -1
        : COHORT_AGES.findIndex((limit) => now - since <= limit);
    const bucket =
      since === null
        ? COHORT_AGES.length + 1
        : age === -1
          ? COHORT_AGES.length
          : age;
    const cohort = cohorts.get(bucket) ?? { since, authors: [] };
    if (since !== null && cohort.since !== null)
      cohort.since = Math.min(cohort.since, since);
    cohort.authors.push(author);
    cohorts.set(bucket, cohort);
  }

  // Recent cohorts are cheap, so they run first; the full-history cohort runs last
  return [...cohorts.entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([, cohort]) => {
      const batches: SyncBatch[] = [];
      for (let i = 0; i < cohort.authors.length; i += batchSize) {
        batches.push({
          since: cohort.since,
          authors: cohort.authors.slice(i, i + batchSize),
        });
      }
      return batches;
    });
}

/**
 * Builds the outbox map for a batch: which authors to request from which
 * relay. NIP-65 outboxes are optionally narrowed by optimal relay selection,
 * then `extraRelays` are added for every author. Authors with no relays are
 * left out. The relays serving the most authors come first.
 */
export function planRelayTasks(
  outboxes: Map<string, string[]>,
  extraRelays: string[],
  selection: Pick<SyncTuning, "maxConnections" | "maxRelaysPerUser">,
): RelayTask[] {
  let pointers: ProfilePointer[] = [...outboxes].map(([pubkey, relays]) => ({
    pubkey,
    relays,
  }));
  if (
    selection.maxConnections !== null ||
    selection.maxRelaysPerUser !== null
  ) {
    pointers = selectOptimalRelays(pointers, {
      maxConnections: selection.maxConnections ?? Infinity,
      maxRelaysPerUser: selection.maxRelaysPerUser ?? undefined,
    });
  }
  const withExtras = pointers.map((pointer) => ({
    pubkey: pointer.pubkey,
    relays: relaySet(pointer.relays ?? [], extraRelays),
  }));

  return Object.entries(createOutboxMap(withExtras))
    .map(([relay, users]) => ({
      relay,
      authors: [...new Set(users.map((user) => user.pubkey))].sort(),
    }))
    .sort(
      (a, b) =>
        b.authors.length - a.authors.length || a.relay.localeCompare(b.relay),
    );
}

interface Discovery {
  outboxes: Map<string, string[]>;
  error?: string;
}

/**
 * Loads every author's NIP-65 relay list in one sync per lookup relay, into
 * the shared store so later lookups reuse it
 */
async function discoverOutboxes(
  config: SyncRunConfig,
  pubkeys: string[],
  signal?: AbortSignal,
): Promise<Discovery> {
  const outboxes = new Map<string, string[]>();
  if (config.lookupRelays.length === 0) {
    for (const pubkey of pubkeys) outboxes.set(pubkey, []);
    return { outboxes };
  }

  // The local relays often already hold the relay lists
  const relays = relaySet(
    config.destinations,
    config.lookupRelays,
    config.extraRelays,
  );
  let error: string | undefined;
  try {
    const { status } = await runLoader(
      syncPool,
      syncEventStore,
      relays,
      { kinds: [kinds.RelayList], authors: pubkeys },
      config,
      signal,
    );
    const errors = relayErrors(status);
    const total = Object.keys(status.relays).length;
    if (total > 0 && errors.length === total) error = errors.join("; ");
  } catch (cause) {
    error = message(cause);
  }

  for (const pubkey of pubkeys) {
    const list = syncEventStore.getReplaceable(kinds.RelayList, pubkey);
    outboxes.set(pubkey, list ? getOutboxes(list) : []);
  }
  return { outboxes, error: error && `Outbox discovery: ${error}` };
}

function buildFilter(
  config: SyncAppConfig,
  authors: string[],
  since: number | null,
): Filter {
  return {
    authors,
    ...(config.kinds.include && { kinds: config.kinds.include }),
    ...(since !== null && { since }),
  };
}

type TaskOutput =
  | { event: NostrEvent }
  | { task: RelayTask; status: SyncLoaderStatus; final: boolean };

/** Runs one relay task: emits its events as they arrive and every status, the last one marked final */
function runTask(
  loader: SyncLoader,
  config: SyncAppConfig,
  filter: Filter,
  task: RelayTask,
): Observable<TaskOutput> {
  return defer(() => {
    const { events$, status$ } = loader({
      ...loadRequest(config, [task.relay], {
        ...filter,
        authors: task.authors,
      }),
      concurrency: 1,
    });
    const statuses$ = status$.pipe(share());
    return merge(
      events$.pipe(map((event) => ({ event }))),
      statuses$.pipe(map((status) => ({ task, status, final: false }))),
      statuses$.pipe(
        takeLast(1),
        map((status) => ({ task, status, final: true })),
      ),
    );
  });
}

interface AuthorProgress {
  errors: string[];
  imported: number[];
  failed: number[];
}

function describeTask(task: RelayTask, status: SyncLoaderStatus): string {
  const relay = Object.values(status.relays)[0];
  const method =
    relay?.method === "negentropy"
      ? "NIP-77"
      : relay?.method === "request"
        ? "REQ"
        : "-";
  const outcome =
    relay?.state === "complete"
      ? `${relay.count} events`
      : (relay?.state ?? "unknown");
  return `${task.relay}: ${outcome} via ${method} for ${task.authors.length} authors`;
}

/** What the local relays already hold for a batch */
export interface Inventory {
  /** Every event any local relay holds, once each */
  all: NostrEvent[];
  /** Events every local relay holds */
  everywhere: NostrEvent[];
  /** The local relays that don't have an event, in the order given */
  missing(relays: string[], id: string): string[];
}

/** Combines each local relay's events, in the same order as the relays */
export function planInventory(perRelay: NostrEvent[][]): Inventory {
  const held = perRelay.map((events) => new Set(events.map((e) => e.id)));
  const all = new Map<string, NostrEvent>();
  for (const events of perRelay)
    for (const event of events) all.set(event.id, event);
  return {
    all: [...all.values()],
    everywhere: [...all.values()].filter((event) =>
      held.every((ids) => ids.has(event.id)),
    ),
    missing: (relays, id) => relays.filter((_, i) => !held[i]?.has(id)),
  };
}

/** Loads the events one local relay already holds for a batch filter */
async function loadInventory(
  relay: string,
  filter: Filter,
  config: SyncRunConfig,
  signal?: AbortSignal,
): Promise<NostrEvent[]> {
  const store = archiveStore();
  try {
    const { events, status } = await runLoader(
      syncPool,
      store,
      [relay],
      filter,
      config,
      signal,
    );
    const errors = relayErrors(status);
    if (errors.length > 0)
      throw new Error(`Local relay inventory failed: ${errors.join("; ")}`);
    return events;
  } finally {
    store.dispose();
  }
}

async function syncBatch(
  config: SyncRunConfig,
  state: SyncState,
  batch: SyncBatch,
  index: number,
  total: number,
  tracked: Set<string>,
  options: SyncOptions,
): Promise<AuthorSyncResult[]> {
  const { signal, media } = options;
  const report = options.onProgress ?? (() => {});
  const log = (message: string) => report({ type: "log", message });
  const store = archiveStore();
  const pubkeys = batch.authors.map((author) => author.pubkey);
  const progress = new Map<string, AuthorProgress>(
    pubkeys.map((pubkey) => [pubkey, { errors: [], imported: [], failed: [] }]),
  );
  const cursorOf = (pubkey: string) =>
    tracked.has(pubkey) ? (state.cursors[pubkey] ?? null) : null;
  const fail = (pubkeys: Iterable<string>, error: string) => {
    for (const pubkey of pubkeys) progress.get(pubkey)!.errors.push(error);
  };
  let covered = new Set<string>();
  let discoveryError: string | undefined;
  let planned = false;

  const label = `batch ${index + 1}/${total}`;
  const window =
    batch.since === null
      ? "full history"
      : `since ${new Date(batch.since * 1000).toISOString()}`;
  log(`Syncing ${label}: ${pubkeys.length} authors, ${window}`);
  report({ type: "batch", index, phase: "discovering" });
  try {
    const discovery = await discoverOutboxes(config, pubkeys, signal);
    discoveryError = discovery.error;
    if (discoveryError) log(discoveryError);
    const tasks = planRelayTasks(
      discovery.outboxes,
      config.extraRelays,
      config.sync,
    );
    covered = new Set(tasks.flatMap((task) => task.authors));
    planned = true;
    if (discoveryError) fail(covered, discoveryError);

    if (covered.size > 0 && !signal?.aborted) {
      report({
        type: "batch",
        index,
        phase: "inventory",
        relays: tasks.length,
      });
      const filter = buildFilter(config, [...covered], batch.since);
      const inventory = planInventory(
        await Promise.all(
          config.destinations.map((relay) =>
            loadInventory(relay, filter, config, signal),
          ),
        ),
      );
      // Events every local relay has are in the store, so NIP-77 relays only
      // send the events at least one of them is missing
      for (const event of inventory.everywhere) store.add(event);
      const seen = new Set(inventory.everywhere.map((event) => event.id));
      for (const event of inventory.all) media?.enqueue(event);
      log(
        `Loaded ${inventory.all.length} local relay events; syncing ${covered.size} authors from ` +
          `${tasks.length} relays...`,
      );
      report({
        type: "batch",
        index,
        phase: "syncing",
        existing: inventory.all.length,
        relays: tasks.length,
      });

      const loader = createSyncLoader({ eventStore: store, pool: syncPool });
      await lastValueFrom(
        from(tasks).pipe(
          mergeMap(
            (task) => runTask(loader, config, filter, task),
            config.sync.relayConcurrency,
          ),
          takeUntil(aborted(signal)),
          mergeMap(async (output) => {
            if ("status" in output) {
              const relay = Object.values(output.status.relays)[0];
              if (relay)
                report({
                  type: "relay",
                  batch: index,
                  relay: output.task.relay,
                  authors: output.task.authors.length,
                  status: relay,
                });
              if (!output.final) return;
              log(describeTask(output.task, output.status));
              for (const error of relayErrors(output.status))
                fail(output.task.authors, error);
              const gap = incompleteBoundary(output.status);
              if (gap !== undefined) {
                // Events in that second may be missing, so no cursor may pass it
                const error = `${output.task.relay}: events at ${new Date(gap * 1000).toISOString()} may be missing; raise the page size`;
                for (const pubkey of output.task.authors) {
                  const author = progress.get(pubkey)!;
                  author.errors.push(error);
                  author.failed.push(gap);
                }
              }
              return;
            }
            const { event } = output;
            // Several relays return the same event; claim it before the publish awaits
            if (!shouldPublishEvent(event, filter, config.kinds.exclude, seen))
              return;
            seen.add(event.id);
            const author = progress.get(event.pubkey)!;
            try {
              const failures: string[] = [];
              await Promise.all(
                inventory
                  .missing(config.destinations, event.id)
                  .map(async (relay) => {
                    try {
                      const response = await syncPool
                        .relay(relay)
                        .publish(event, {
                          timeout: config.sync.timeoutMs,
                          ...relayAuthOptions(config),
                        });
                      if (!response.ok)
                        throw new Error(
                          response.message || "relay rejected event",
                        );
                    } catch (error) {
                      failures.push(
                        config.destinations.length > 1
                          ? `${relay}: ${message(error)}`
                          : message(error),
                      );
                    }
                  }),
              );
              // An event counts once every local relay has it, so a relay
              // that refused it is retried next time
              if (failures.length) throw new Error(failures.join("; "));
              media?.enqueue(event);
              author.imported.push(event.created_at);
              report({ type: "published", pubkey: event.pubkey, ok: true });
            } catch (error) {
              author.errors.push(`Publish ${event.id}: ${message(error)}`);
              author.failed.push(event.created_at);
              report({ type: "published", pubkey: event.pubkey, ok: false });
            }
          }, config.sync.publishConcurrency),
        ),
        { defaultValue: undefined },
      );
    }
    if (signal?.aborted) fail(planned ? covered : pubkeys, STOPPED);
  } catch (error) {
    fail(planned ? covered : pubkeys, message(error));
    log(`Failed ${label}: ${message(error)}`);
  } finally {
    store.dispose();
  }

  const results = batch.authors.map((author): AuthorSyncResult => {
    const { pubkey, label } = author;
    const { errors, imported, failed } = progress.get(pubkey)!;
    const cursor = cursorOf(pubkey);
    if (planned && !covered.has(pubkey)) {
      if (discoveryError) {
        return {
          pubkey,
          label,
          status: "failed",
          imported: 0,
          cursor,
          errors: [discoveryError],
        };
      }
      return { pubkey, label, status: "skipped", imported: 0, cursor, errors };
    }

    const latest = advanceCursor(cursor, imported, failed);
    if (tracked.has(pubkey) && imported.length > 0)
      state.cursors[pubkey] = latest;
    const status =
      errors.length > 0
        ? imported.length > 0
          ? "partial"
          : "failed"
        : "success";
    if (imported.length > 0 || errors.length > 0) {
      log(
        `Finished ${name(author)}: ${imported.length} imported${
          errors.length ? `, ${errors.length} errors` : ""
        }.`,
      );
    }
    return {
      pubkey,
      label,
      status,
      imported: imported.length,
      cursor: latest,
      errors,
    };
  });
  report({ type: "batch", index, phase: "done" });
  report({ type: "results", batch: index, results });
  return results;
}

async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        results[index] = await mapper(items[index], index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/**
 * Mirrors every tracked author, or just `requested` pubkeys, into the
 * local relays. Requested pubkeys that no source tracks get a one-off full
 * sync and their cursors are never stored. `state` is updated in place.
 */
export async function syncAuthors(
  config: SyncRunConfig,
  state: SyncState,
  requested: string[],
  options: SyncOptions = {},
): Promise<AuthorSyncResult[]> {
  const report = options.onProgress ?? (() => {});
  const log = (message: string) => report({ type: "log", message });
  const configured = await resolveTargets(
    config,
    log,
    config.sources,
    (source, members) => report({ type: "list", source, members }),
  );
  const known = new Map(configured.map((target) => [target.pubkey, target]));
  const authors: SyncTarget[] =
    requested.length > 0
      ? [...new Set(requested)].map((pubkey) => known.get(pubkey) ?? { pubkey })
      : configured;
  if (config.destinations.length === 0)
    throw new Error("No local relays to copy events to; add one in settings");
  if (authors.length === 0) {
    // Distinguish an empty config from sources that resolved to nothing
    throw new Error(
      config.sources.length === 0
        ? "No sources yet; add a public key or list to sync"
        : "No pubkeys to sync: every source is empty or could not be loaded",
    );
  }

  const tracked = new Set(
    authors
      .filter((author) => known.has(author.pubkey))
      .map((author) => author.pubkey),
  );
  const batches = planBatches(
    authors,
    (pubkey) =>
      options.full || !tracked.has(pubkey)
        ? null
        : (state.cursors[pubkey] ?? null),
    config.sync.batchSize,
  );
  report({ type: "plan", authors: authors.length, batches });

  const results = await mapConcurrent(
    batches,
    options.authorConcurrency ?? config.sync.authorConcurrency,
    async (batch, index) => {
      if (options.signal?.aborted) {
        const results = batch.authors.map((author): AuthorSyncResult => ({
          pubkey: author.pubkey,
          label: author.label,
          status: "skipped",
          imported: 0,
          cursor: tracked.has(author.pubkey)
            ? (state.cursors[author.pubkey] ?? null)
            : null,
          errors: [STOPPED],
        }));
        report({ type: "results", batch: index, results });
        return results;
      }
      const results = await syncBatch(
        config,
        state,
        batch,
        index,
        batches.length,
        tracked,
        options,
      );
      options.onState?.(state);
      return results;
    },
  );
  const byPubkey = new Map(
    results.flat().map((result) => [result.pubkey, result]),
  );
  return authors.map((author) => byPubkey.get(author.pubkey)!);
}
