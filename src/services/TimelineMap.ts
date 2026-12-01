import type { Filter } from "applesauce-core/helpers";
import { Relay } from "applesauce-relay";
import {
  animationFrameScheduler,
  auditTime,
  catchError,
  combineLatest,
  defer,
  EMPTY,
  lastValueFrom,
  map,
  type Observable,
  of,
  shareReplay,
  startWith,
  Subject,
  switchMap,
  tap,
  timeout,
  toArray,
} from "rxjs";
import { DEFAULT_LOCAL_RELAYS, getConfig } from "./ConfigService";
import {
  mergeDetail,
  probeChunked,
  type ChunkOptions,
  type MapBucket,
} from "./NegentropyProbe";

/** Time resolution of each chunk, as a fraction of its length */
const CHUNK_BINS = 400;
const SETTING_KEY = "timeline-map";

/** Whether the timeline map is turned on, it is by default */
export function loadTimelineMapEnabled(): boolean {
  try {
    return localStorage.getItem(SETTING_KEY) !== "off";
  } catch {
    return true;
  }
}

export function saveTimelineMapEnabled(enabled: boolean) {
  try {
    localStorage.setItem(SETTING_KEY, enabled ? "on" : "off");
  } catch {
    // Not saved, it still applies until the page reloads
  }
}

/** Negentropy filters have no full text search, so those results can't be mapped */
export const canMapTimeline = (filters: Filter[] | undefined) =>
  !!filters && filters.length > 0 && !filters.some((f) => f.search);

export interface TimelineMapState {
  /** The local relay the map came from */
  relay: string;
  buckets: MapBucket[];
  /** Oldest and newest event times */
  span: [number, number];
  /** Estimated number of matching events */
  total: number;
  /** Still refining */
  loading: boolean;
}

export interface TimelineMap {
  /** null while there is nothing to show: no NIP-77 relay, full text search, or still looking */
  state$: Observable<TimelineMapState | null>;
  /** Map a window in more detail, for when the view is zoomed in on it */
  refine(since: number, until: number): void;
}

/** Relays the map talks to directly; window.nostrdb keeps its own pool private */
const relays = new Map<string, Relay>();
/** Whether each relay answered negentropy, once known */
const support = new Map<string, boolean>();

function relayFor(url: string): Relay {
  let relay = relays.get(url);
  if (!relay) {
    relay = new Relay(url);
    relays.set(url, relay);
  }
  return relay;
}

/** NIP-11 says NIP-77, says something else, or couldn't be read */
async function nip11Hint(relay: Relay): Promise<boolean | undefined> {
  try {
    const nips = await Promise.race([
      relay.getSupported(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    return nips ? nips.includes(77) : undefined;
  } catch {
    return undefined;
  }
}

/** When a few events happened, for ids negentropy gave no bounds for */
async function eventTimes(
  relay: Relay,
  ids: string[],
): Promise<Map<string, number>> {
  const times = new Map<string, number>();
  try {
    const events = await lastValueFrom(
      relay.request({ ids }).pipe(toArray(), timeout(5000)),
    );
    for (const event of events) times.set(event.id, event.created_at);
  } catch {
    // The map falls back to placing them between their bounds
  }
  return times;
}

/** Negentropy filters can't do `limit`, and the map covers every match */
const mapFilter = ({ limit: _l, ...rest }: Filter): Filter => rest;

/**
 * Maps every OR branch on one relay, a window at a time so the relay never
 * loads every match at once, and adds them up
 */
function mapRelay(relay: Relay, filters: Filter[], opts: ChunkOptions) {
  return combineLatest(
    filters.map((filter) =>
      probeChunked(relay, filter, {
        times: (ids) => eventTimes(relay, ids),
        ...opts,
      }),
    ),
  ).pipe(
    map((branches) => ({
      buckets: branches.flatMap((b) => b.buckets),
      complete: branches.every((b) => b.complete),
    })),
  );
}

function spanOf(buckets: MapBucket[]): [number, number] | undefined {
  let lo = Infinity;
  let hi = -Infinity;
  for (const b of buckets) {
    if (b.count <= 0) continue;
    lo = Math.min(lo, b.since);
    hi = Math.max(hi, b.until);
  }
  return lo <= hi ? [lo, hi] : undefined;
}

/**
 * Maps where the events of a search sit in time, using NIP-77 negentropy on
 * the first local relay that supports it. Searches with full text can't be
 * mapped, as negentropy filters have no `search`.
 */
export function createTimelineMap(filters: Filter[]): TimelineMap {
  if (!canMapTimeline(filters)) return { state$: of(null), refine: () => {} };

  const branches = filters.map(mapFilter);
  const urls = getConfig().localRelays ?? DEFAULT_LOCAL_RELAYS;
  const refine$ = new Subject<{ since: number; until: number }>();

  const tryRelay = (i: number): Observable<TimelineMapState | null> => {
    if (i >= urls.length) return of(null);
    const url = urls[i];
    if (support.get(url) === false) return tryRelay(i + 1);

    const relay = relayFor(url);
    let answered = false;
    return defer(async () => support.get(url) ?? (await nip11Hint(relay))).pipe(
      switchMap((hint) =>
        // A relay that doesn't list NIP-77 gets a short time to prove it anyway
        mapRelay(relay, branches, {
          timeout: hint ? 15_000 : 4_000,
          bins: CHUNK_BINS,
        }),
      ),
      tap(() => {
        answered = true;
        support.set(url, true);
      }),
      switchMap((base) => {
        // Detail for zoomed in windows lands on top of the base map
        let buckets = base.buckets;
        const span = spanOf(buckets);
        const state = (loading: boolean): TimelineMapState | null =>
          span
            ? {
                relay: url,
                buckets,
                span,
                total: buckets.reduce((n, b) => n + b.count, 0),
                loading,
              }
            : null;
        if (!base.complete) return of(state(true));

        return refine$.pipe(
          switchMap(({ since, until }) =>
            mapRelay(
              relay,
              branches.map((f) => ({
                ...f,
                since: Math.max(f.since ?? 0, Math.floor(since)),
                until: Math.min(f.until ?? Infinity, Math.ceil(until)),
              })),
              { bins: CHUNK_BINS },
            ).pipe(
              map((detail) => {
                if (detail.complete)
                  buckets = mergeDetail(buckets, detail.buckets, since, until);
                return state(!detail.complete);
              }),
              catchError(() => of(state(false))),
            ),
          ),
          startWith(state(false)),
        );
      }),
      catchError((error) => {
        console.debug(`Timeline map unavailable on ${url}:`, error);
        if (answered) return EMPTY;
        support.set(url, false);
        return tryRelay(i + 1);
      }),
    );
  };

  const state$ = defer(() => tryRelay(0)).pipe(
    auditTime(0, animationFrameScheduler),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  return {
    state$,
    refine: (since, until) => {
      if (until > since) refine$.next({ since, until });
    },
  };
}
