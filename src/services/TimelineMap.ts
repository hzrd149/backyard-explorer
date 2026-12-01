import type { Filter } from "applesauce-core/helpers";
import { Relay } from "applesauce-relay";
import {
  combineLatest,
  lastValueFrom,
  map,
  Observable,
  of,
  ReplaySubject,
  share,
  type Subscription,
  timeout,
  toArray,
} from "rxjs";
import { DEFAULT_LOCAL_RELAYS, getConfig } from "./ConfigService";
import {
  NegentropyUnsupportedError,
  probeWindow,
  type MapBucket,
} from "./NegentropyProbe";
import {
  tileIndexes,
  tileKey,
  tileLevel,
  tileRange,
  tileResolution,
  type MapTile,
} from "./MapTiles";

const SETTING_KEY = "timeline-map";
/** Tiles kept once loaded, the oldest are dropped past this */
const CACHE_TILES = 400;
/** Rest between tiles so the relay can serve other requests */
const PAUSE_MS = 50;

// Narrow screens have no room beside the results, so the map starts off there
const defaultTimelineMapEnabled = () =>
  typeof matchMedia !== "function" || !matchMedia("(max-width: 639px)").matches;

/** Whether the timeline map is turned on: the saved choice, else on except on narrow screens */
export function loadTimelineMapEnabled(): boolean {
  try {
    const stored = localStorage.getItem(SETTING_KEY);
    if (stored === "on" || stored === "off") return stored === "on";
  } catch {
    // Storage is unavailable, fall back to the default
  }
  return defaultTimelineMapEnabled();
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
  /** The local relay the map comes from */
  relay: string;
  /** Every tile loaded or loading, by key */
  tiles: ReadonlyMap<string, MapTile>;
  /** Bumped on every change, the tiles are updated in place */
  version: number;
}

export interface TimelineMap {
  /** null while looking for a relay with NIP-77, or when there is none */
  state$: Observable<TimelineMapState | null>;
  /** Load the tiles a view needs, nearest its middle first */
  request(from: number, to: number): void;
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

/** Negentropy filters can't do `limit` */
const mapFilter = ({ limit: _l, ...rest }: Filter): Filter => rest;

const now = () => Math.floor(Date.now() / 1000);

/** Maps one tile: every OR branch inside the tile's time range, added up */
function loadTile(
  relay: Relay,
  filters: Filter[],
  tile: MapTile,
  wait: number,
): Observable<{ buckets: MapBucket[]; complete: boolean }> {
  const windows = filters.flatMap((f) => {
    const since = Math.max(tile.since, f.since ?? 0);
    const until = Math.min(tile.until, f.until ?? Infinity, now());
    return since <= until ? [{ ...f, since, until }] : [];
  });
  if (windows.length === 0) return of({ buckets: [], complete: true });
  return combineLatest(
    windows.map((f) =>
      probeWindow(relay, f, {
        resolution: tileResolution(tile.level),
        times: (ids) => eventTimes(relay, ids),
        timeout: wait,
      }),
    ),
  ).pipe(
    map((parts) => ({
      buckets: parts.flatMap((p) => p.buckets),
      complete: parts.every((p) => p.complete),
    })),
  );
}

/** The first local relay that answers negentropy for these filters */
async function findRelay(filters: Filter[]): Promise<string | undefined> {
  const urls = getConfig().localRelays ?? DEFAULT_LOCAL_RELAYS;
  for (const url of urls) {
    if (support.get(url) === false) continue;
    if (support.get(url)) return url;
    const relay = relayFor(url);
    if (await nip11Hint(relay)) return url;
    // Not listed: give it a short, cheap negotiation to prove it anyway
    try {
      const t = now();
      await lastValueFrom(
        probeWindow(
          relay,
          { ...filters[0], since: t - 60, until: t },
          { timeout: 4000 },
        ),
      );
      support.set(url, true);
      return url;
    } catch (error) {
      console.debug(`Timeline map: ${url} doesn't support NIP-77`, error);
      support.set(url, false);
    }
  }
  return undefined;
}

/**
 * Maps where the events of a search sit in time with NIP-77 negentropy on
 * the first local relay that supports it. Nothing is loaded up front: the
 * map asks for the time tiles in view, which load one at a time, so the
 * relay is never asked for every match at once.
 */
export function createTimelineMap(filters: Filter[]): TimelineMap {
  if (!canMapTimeline(filters)) return { state$: of(null), request: () => {} };

  const branches = filters.map(mapFilter);
  let onRequest: ((from: number, to: number) => void) | undefined;
  let lastRequest: [number, number] | undefined;

  const source$ = new Observable<TimelineMapState | null>((subscriber) => {
    const tiles = new Map<string, MapTile>();
    let url: string | undefined;
    let relay: Relay | undefined;
    let closed = false;
    let version = 0;
    let wanted: string[] = [];
    let active: { key: string; sub: Subscription } | undefined;
    let pause: ReturnType<typeof setTimeout> | undefined;
    let emitTimer: ReturnType<typeof setTimeout> | undefined;
    let answered = false;

    const emit = () => {
      if (closed || !url || emitTimer) return;
      // Coalesce the updates of a round into one render
      emitTimer = setTimeout(() => {
        emitTimer = undefined;
        if (!closed && url)
          subscriber.next({ relay: url, tiles, version: ++version });
      }, 30);
    };

    /** Drop the oldest tiles that aren't wanted once the cache is full */
    const trim = () => {
      for (const key of [...tiles.keys()]) {
        if (tiles.size <= CACHE_TILES) break;
        if (!wanted.includes(key) && key !== active?.key) tiles.delete(key);
      }
    };

    const pump = () => {
      if (closed || !relay || active || pause) return;
      const key = wanted.find((k) => {
        const tile = tiles.get(k);
        return !tile || (tile.status !== "done" && tile.status !== "error");
      });
      if (!key) return;

      const [level, index] = key.split(":").map(Number);
      const [since, until] = tileRange(level, index);
      const tile: MapTile = {
        level,
        index,
        since,
        until,
        status: "loading",
        buckets: [],
      };
      tiles.set(key, tile);
      emit();

      const next = () => {
        active = undefined;
        emit();
        pause = setTimeout(() => {
          pause = undefined;
          pump();
        }, PAUSE_MS);
      };
      const sub = loadTile(
        relay,
        branches,
        tile,
        answered ? 30_000 : 15_000,
      ).subscribe({
        next: ({ buckets, complete }) => {
          tile.buckets = buckets;
          if (complete) {
            tile.status = "done";
            answered = true;
            support.set(url!, true);
          }
          emit();
        },
        error: (error) => {
          console.debug("Timeline map tile failed", key, error);
          tile.status = "error";
          // The relay turned out not to speak negentropy at all
          if (!answered && error instanceof NegentropyUnsupportedError) {
            support.set(url!, false);
            closed = true;
            subscriber.next(null);
            return;
          }
          next();
        },
        complete: next,
      });
      // A tile with nothing to ask finishes before subscribe returns
      if (tile.status === "loading") active = { key, sub };
      trim();
    };

    onRequest = (from, to) => {
      const span = to - from;
      const level = tileLevel(span);
      const mid = (from + to) / 2;
      // The view first, then half a view either side so short pans are ready
      const inView = tileIndexes(from, to, level);
      const around = tileIndexes(from - span / 2, to + span / 2, level).filter(
        (i) => !inView.includes(i),
      );
      const distance = (i: number) => {
        const [s, u] = tileRange(level, i);
        return Math.abs((s + u) / 2 - mid);
      };
      const limit = now();
      wanted = [
        ...inView.sort((a, b) => distance(a) - distance(b)),
        ...around.sort((a, b) => distance(a) - distance(b)),
      ]
        .filter((i) => tileRange(level, i)[0] <= limit)
        .map((i) => tileKey(level, i));

      // Stop loading a tile that has left the view; it starts over if it comes back
      if (active && !wanted.includes(active.key)) {
        active.sub.unsubscribe();
        tiles.delete(active.key);
        active = undefined;
        emit();
      }
      pump();
    };

    findRelay(branches).then((found) => {
      if (closed) return;
      if (!found) return subscriber.next(null);
      url = found;
      relay = relayFor(found);
      subscriber.next({ relay: url, tiles, version: ++version });
      if (lastRequest) onRequest!(...lastRequest);
    });

    return () => {
      closed = true;
      clearTimeout(pause);
      clearTimeout(emitTimer);
      active?.sub.unsubscribe();
      onRequest = undefined;
    };
  });

  return {
    state$: source$.pipe(
      share({
        connector: () => new ReplaySubject(1),
        resetOnRefCountZero: true,
      }),
    ),
    request: (from, to) => {
      if (!(to > from)) return;
      lastRequest = [from, to];
      onRequest?.(from, to);
    },
  };
}
