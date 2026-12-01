import type { Filter } from "applesauce-core/helpers";
import { Relay } from "applesauce-relay";
import {
  animationFrameScheduler,
  auditTime,
  catchError,
  combineLatest,
  defer,
  EMPTY,
  firstValueFrom,
  from,
  map,
  type Observable,
  of,
  shareReplay,
  startWith,
  Subject,
  switchMap,
  tap,
  timeout,
} from "rxjs";
import { DEFAULT_LOCAL_RELAYS, getConfig } from "./ConfigService";
import {
  mergeDetail,
  probeTimeline,
  toBuckets,
  type MapBucket,
  type ProbeOptions,
} from "./NegentropyProbe";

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

/** NIP-45 count on the same relay, so the map can show real numbers */
async function relayCount(
  relay: Relay,
  filter: Filter,
): Promise<number | undefined> {
  try {
    const { count } = await firstValueFrom(
      relay.count([filter]).pipe(timeout(5000)),
    );
    return typeof count === "number" ? count : undefined;
  } catch {
    return undefined;
  }
}

/** Negentropy filters can't do `limit`, and the map covers every match */
const mapFilter = ({ limit: _l, ...rest }: Filter): Filter => rest;

/** Maps every OR branch on one relay and adds them up */
function mapRelay(
  relay: Relay,
  filters: Filter[],
  opts: ProbeOptions,
  count: boolean,
) {
  return combineLatest(
    filters.map((filter) =>
      combineLatest([
        probeTimeline(relay, filter, opts),
        count
          ? from(relayCount(relay, filter)).pipe(startWith(undefined))
          : of(undefined),
      ]).pipe(
        map(([result, total]) => ({
          buckets: toBuckets(result, total),
          complete: result.complete,
        })),
      ),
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
  if (filters.length === 0 || filters.some((f) => f.search))
    return { state$: of(null), refine: () => {} };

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
        mapRelay(relay, branches, { timeout: hint ? 15_000 : 4_000 }, true),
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
              { bins: 1000 },
              false,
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
