import { EventStore } from "applesauce-core";
import {
  matchFilter,
  relaySet,
  unixNow,
  verifyEvent,
} from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import {
  createSyncLoader,
  type SyncLoaderPool,
  type SyncLoaderStatus,
  type SyncRelayStatus,
} from "applesauce-loaders/loaders";
import {
  lastValueFrom,
  map,
  merge,
  mergeMap,
  Observable,
  takeUntil,
  toArray,
} from "rxjs";
import { localLiveness, pool } from "./Nostr";
import { isOfflineSyncRelay } from "./SyncMonitors";
import { loadSyncOutboxes, relayAuthOptions } from "./SyncNostr";
import { resolveTargets } from "./SyncSources";
import type {
  AuthorSyncResult,
  ListSource,
  SyncAppConfig,
  SyncRunConfig,
  SyncState,
  SyncTarget,
} from "./SyncTypes";

/** Something that mirrors the media an event references, e.g. a Blossom cache */
export interface MediaSink {
  enqueue(event: NostrEvent): void;
}

/** What the author being synced is doing */
export type AuthorPhase = "discovering" | "inventory" | "syncing";

/** Progress reported while a sync runs */
export type SyncProgress =
  | { type: "log"; message: string }
  | {
      type: "list";
      source: ListSource;
      /** The list's members, or undefined when it couldn't be loaded */
      pubkeys: string[] | undefined;
    }
  /** The authors to sync, in the order they will run */
  | { type: "plan"; authors: SyncTarget[] }
  | {
      type: "author";
      author: SyncTarget;
      phase: AuthorPhase;
      /** The inclusive lower bound of the load, or null for full history */
      since: number | null;
      /** Events already on the local relays, once the inventory is loaded */
      existing?: number;
      /** Source relays being loaded from */
      relays?: number;
    }
  | { type: "relay"; pubkey: string; relay: string; status: SyncRelayStatus }
  /** An event copied to the local relays, or one that failed to copy */
  | { type: "published"; pubkey: string; ok: boolean; event: NostrEvent }
  | { type: "result"; result: AuthorSyncResult };

export interface SyncOptions {
  /** Ignore cursors when fetching; stored cursors never move backwards */
  full?: boolean;
  /** Stops the run: the current author winds down and the rest are skipped */
  signal?: AbortSignal;
  /** Mirrors media from local relay inventory and published events */
  media?: MediaSink;
  onProgress?: (progress: SyncProgress) => void;
  /** Called with the updated state after each tracked author, to persist it */
  onState?: (state: SyncState) => void;
  /**
   * Reserves an author for this run just before it syncs, so runs going at
   * once never sync the same author together. When it returns false the
   * author is skipped. Each successful claim is followed by `release`.
   */
  claim?: (pubkey: string) => boolean;
  release?: (pubkey: string) => void;
}

interface LoadResult {
  events: NostrEvent[];
  status: SyncLoaderStatus;
}

export const STOPPED = "Stopped before finishing";
export const CLAIMED = "Already syncing in another job";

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
 * The new cursor after an author syncs: the latest timestamp the local relays
 * hold, but never past an earlier failed publication, so resuming inclusively
 * retries it
 */
export function advanceCursor(
  cursor: number | null,
  heldTimestamps: number[],
  failedTimestamps: number[],
): number | null {
  if (heldTimestamps.length === 0) return cursor;
  // Loops rather than spreads: a full history can hold more events than fit
  // in an argument list
  let latest = cursor ?? 0;
  for (const timestamp of heldTimestamps)
    if (timestamp > latest) latest = timestamp;
  for (const timestamp of failedTimestamps)
    if (timestamp < latest) latest = timestamp;
  return Math.max(cursor ?? 0, latest);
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

/**
 * The relays to load one author from: their NIP-65 outboxes, optionally
 * capped, plus the extra relays every author is searched on
 */
export function authorRelays(
  outboxes: string[],
  extraRelays: string[],
  maxRelaysPerUser: number | null,
  offline: (url: string) => boolean = isOfflineSyncRelay,
): string[] {
  const own = relaySet(outboxes).filter((url) => !offline(url));
  return relaySet(
    maxRelaysPerUser === null ? own : own.slice(0, maxRelaysPerUser),
    relaySet(extraRelays).filter((url) => !offline(url)),
  );
}

/**
 * Puts the authors synced longest ago (or never) first, so a run that was
 * interrupted picks up with the authors it didn't reach
 */
export function orderAuthors(
  authors: SyncTarget[],
  lastSynced: Record<string, number>,
): SyncTarget[] {
  return [...authors].sort(
    (a, b) => (lastSynced[a.pubkey] ?? 0) - (lastSynced[b.pubkey] ?? 0),
  );
}

function buildFilter(
  config: SyncAppConfig,
  pubkey: string,
  since: number | null,
): Filter {
  return {
    authors: [pubkey],
    ...(config.kinds.include && { kinds: config.kinds.include }),
    ...(since !== null && { since }),
  };
}

function describeRelay(status: SyncRelayStatus): string {
  const method =
    status.method === "negentropy"
      ? "NIP-77"
      : status.method === "request"
        ? "REQ"
        : "-";
  const outcome =
    status.state === "complete" ? `${status.count} events` : status.state;
  return `${status.relay}: ${outcome} via ${method}`;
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
      // Inventory must always query the configured destination, even during backoff.
      { relay: (url) => pool.relay(url) },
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

/** Publishes an event to the local relays that don't have it yet */
async function publishLocally(
  config: SyncRunConfig,
  inventory: Inventory,
  event: NostrEvent,
): Promise<void> {
  const failures: string[] = [];
  await Promise.all(
    inventory.missing(config.destinations, event.id).map(async (relay) => {
      try {
        const response = await pool.relay(relay).publish(event, {
          timeout: config.sync.timeoutMs,
          ...relayAuthOptions(config),
        });
        if (!response.ok)
          throw new Error(response.message || "relay rejected event");
      } catch (error) {
        failures.push(
          config.destinations.length > 1
            ? `${relay}: ${message(error)}`
            : message(error),
        );
      }
    }),
  );
  // An event counts once every local relay has it, so a relay that refused
  // it is retried next time
  if (failures.length) throw new Error(failures.join("; "));
}

/**
 * Copies one author's events into the local relays: finds their outboxes,
 * loads what the local relays already hold, then loads the rest from every
 * source relay at once and publishes what's missing. The returned cursor only
 * moves when the author finished without being stopped.
 */
export async function syncAuthor(
  config: SyncRunConfig,
  author: SyncTarget,
  cursor: number | null,
  since: number | null,
  options: SyncOptions = {},
): Promise<AuthorSyncResult> {
  const { signal, media } = options;
  const { pubkey, label } = author;
  const report = options.onProgress ?? (() => {});
  const log = (message: string) => report({ type: "log", message });
  const phase = (
    phase: AuthorPhase,
    extra: { existing?: number; relays?: number } = {},
  ) => report({ type: "author", author, phase, since, ...extra });

  const errors: string[] = [];
  /** Timestamps the local relays are known to hold */
  const held: number[] = [];
  /** Timestamps that may still be missing, which the cursor must not pass */
  const failed: number[] = [];
  let imported = 0;
  const store = archiveStore();

  const result = (
    status: AuthorSyncResult["status"],
    next: number | null,
  ): AuthorSyncResult => ({
    pubkey,
    label,
    status,
    imported,
    cursor: next,
    errors,
  });

  try {
    phase("discovering");
    const outboxes = (await loadSyncOutboxes([pubkey], signal)).get(pubkey);
    const skipped = new Set<string>();
    const relays = authorRelays(
      outboxes ?? [],
      config.extraRelays,
      config.sync.maxRelaysPerUser,
      (url) => {
        if (!isOfflineSyncRelay(url)) return false;
        skipped.add(url);
        return true;
      },
    );
    if (skipped.size)
      log(
        `Skipped offline source relays for ${pubkey}: ${[...skipped].join(", ")}`,
      );
    if (signal?.aborted) {
      errors.push(STOPPED);
      return result("skipped", cursor);
    }
    if (relays.length === 0) {
      errors.push(
        skipped.size
          ? "All source relays reported offline"
          : "No relay list (NIP-65) found, and no extra relays to search",
      );
      return result("skipped", cursor);
    }

    phase("inventory", { relays: relays.length });
    const filter = buildFilter(config, pubkey, since);
    const inventory = planInventory(
      await Promise.all(
        config.destinations.map((relay) =>
          loadInventory(relay, filter, config, signal),
        ),
      ),
    );
    // Events every local relay has go in the store, so NIP-77 relays only
    // send the ones at least one of them is missing
    for (const event of inventory.everywhere) {
      store.add(event);
      held.push(event.created_at);
    }
    const seen = new Set(inventory.everywhere.map((event) => event.id));
    for (const event of inventory.all) media?.enqueue(event);

    phase("syncing", { existing: inventory.all.length, relays: relays.length });
    const loader = createSyncLoader({
      eventStore: store,
      pool,
      liveness: localLiveness,
    });
    const { events$, status$ } = loader(loadRequest(config, relays, filter));
    let finalStatus: SyncLoaderStatus | undefined;
    const relayProgress$ = status$.pipe(
      map((status) => {
        finalStatus = status;
        for (const relay of Object.values(status.relays))
          report({ type: "relay", pubkey, relay: relay.relay, status: relay });
        return undefined;
      }),
    );
    await lastValueFrom(
      merge(events$, relayProgress$).pipe(
        takeUntil(aborted(signal)),
        mergeMap(async (event) => {
          if (!event) return;
          // Several relays return the same event; claim it before the publish awaits
          if (!shouldPublishEvent(event, filter, config.kinds.exclude, seen))
            return;
          seen.add(event.id);
          try {
            await publishLocally(config, inventory, event);
            media?.enqueue(event);
            imported++;
            held.push(event.created_at);
            report({ type: "published", pubkey, ok: true, event });
          } catch (error) {
            errors.push(`Publish ${event.id}: ${message(error)}`);
            failed.push(event.created_at);
            report({ type: "published", pubkey, ok: false, event });
          }
        }, config.sync.publishConcurrency),
      ),
      { defaultValue: undefined },
    );

    if (finalStatus) {
      for (const relay of Object.values(finalStatus.relays))
        log(describeRelay(relay));
      errors.push(...relayErrors(finalStatus));
      const gap = incompleteBoundary(finalStatus);
      if (gap !== undefined) {
        // Events in that second may be missing, so the cursor may not pass it
        errors.push(
          `Events at ${new Date(gap * 1000).toISOString()} may be missing; raise the page size`,
        );
        failed.push(gap);
      }
    }
  } catch (error) {
    errors.push(message(error));
  } finally {
    store.dispose();
  }

  // Events arrive out of order, so a stopped author keeps its old cursor
  if (signal?.aborted) {
    errors.push(STOPPED);
    return result(imported > 0 ? "partial" : "skipped", cursor);
  }
  const next = advanceCursor(cursor, held, failed);
  const status =
    errors.length > 0 ? (imported > 0 ? "partial" : "failed") : "success";
  if (imported > 0 || errors.length > 0) {
    log(
      `Finished ${name(author)}: ${imported} imported${
        errors.length ? `, ${errors.length} errors` : ""
      }.`,
    );
  }
  return result(status, next);
}

/**
 * Mirrors every tracked author, or just `requested` pubkeys, into the local
 * relays, one author at a time. Authors synced longest ago go first, and each
 * tracked author's cursor is saved as soon as they finish, so a reload or a
 * stop loses at most the author in progress. Requested pubkeys that no source
 * tracks get a one-off full sync and nothing is stored for them. `state` is
 * updated in place, and cursors are read from it as each author starts, so
 * runs going at once can share one state object.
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
    (source, pubkeys) => report({ type: "list", source, pubkeys }),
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

  const queue = orderAuthors(authors, state.lastSynced);
  report({ type: "plan", authors: queue });

  const results: AuthorSyncResult[] = [];
  for (const author of queue) {
    const tracked = known.has(author.pubkey);
    const skip = (reason: string): AuthorSyncResult => ({
      pubkey: author.pubkey,
      label: author.label,
      status: "skipped",
      imported: 0,
      cursor: tracked ? (state.cursors[author.pubkey] ?? null) : null,
      errors: [reason],
    });
    let result: AuthorSyncResult;
    if (options.signal?.aborted) result = skip(STOPPED);
    else if (options.claim && !options.claim(author.pubkey))
      result = skip(CLAIMED);
    else {
      try {
        // Read once claimed: another run may have just moved it
        const cursor = tracked ? (state.cursors[author.pubkey] ?? null) : null;
        result = await syncAuthor(
          config,
          author,
          cursor,
          options.full ? null : cursor,
          options,
        );
        if (tracked && !options.signal?.aborted) {
          if (result.cursor !== null)
            state.cursors[author.pubkey] = result.cursor;
          state.lastSynced[author.pubkey] = unixNow();
          options.onState?.(state);
        }
      } finally {
        options.release?.(author.pubkey);
      }
    }
    results.push(result);
    report({ type: "result", result });
  }

  const byPubkey = new Map(results.map((result) => [result.pubkey, result]));
  return authors.map((author) => byPubkey.get(author.pubkey)!);
}
