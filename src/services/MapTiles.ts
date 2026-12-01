import type { MapBucket } from "./NegentropyProbe";

/**
 * Time tiles for the timeline map, like the tiles of a slippy map: each zoom
 * level splits time into aligned tiles of a fixed length, so a tile loaded
 * once can be drawn again at any position without asking the relay.
 */

export const HOUR = 60 * 60;
/** Levels above the finest, one hour tiles; each doubles the tile length */
export const MAX_LEVEL = 20;
/** Tiles per view at most; a view covers two to four tiles */
const TILES_PER_VIEW = 4;
/** Detail inside a tile: its length over this many steps */
export const TILE_STEPS = 128;

export type TileStatus = "loading" | "done" | "error";

export interface MapTile {
  level: number;
  index: number;
  since: number;
  until: number;
  status: TileStatus;
  /** Buckets loaded so far; final once `status` is done */
  buckets: MapBucket[];
}

export const tileKey = (level: number, index: number) => `${level}:${index}`;

export const tileDuration = (level: number) => HOUR * 2 ** level;

/** The level whose tiles split a view of this span into two to four */
export function tileLevel(span: number): number {
  const level = Math.ceil(Math.log2(span / TILES_PER_VIEW / HOUR));
  return Math.min(MAX_LEVEL, Math.max(0, level));
}

/** Seconds per step of detail at a level */
export const tileResolution = (level: number) =>
  tileDuration(level) / TILE_STEPS;

/** The time range of a tile; `until` is inclusive */
export function tileRange(level: number, index: number): [number, number] {
  const d = tileDuration(level);
  return [index * d, (index + 1) * d - 1];
}

/** Indexes of the tiles a time range touches */
export function tileIndexes(from: number, to: number, level: number) {
  const d = tileDuration(level);
  const out: number[] = [];
  for (let i = Math.floor(from / d); i <= Math.floor(to / d); i++) out.push(i);
  return out;
}

/** The part of the buckets inside a range, splitting those across its edges by length */
export function clipBuckets(
  buckets: MapBucket[],
  since: number,
  until: number,
): MapBucket[] {
  const out: MapBucket[] = [];
  for (const b of buckets) {
    if (b.until < since || b.since > until) continue;
    if (b.since >= since && b.until <= until) {
      out.push(b);
      continue;
    }
    const lo = Math.max(b.since, since);
    const hi = Math.min(b.until, until);
    const width = b.until - b.since;
    out.push({ since: lo, until: hi, count: (b.count * (hi - lo)) / width });
  }
  return out;
}

export interface ViewData {
  buckets: MapBucket[];
  /** Ranges with nothing to draw yet */
  missing: [number, number][];
  /** Some tile in view is still loading */
  loading: boolean;
}

/**
 * The buckets to draw for a view at a level. A tile that isn't loaded yet
 * borrows from a loaded tile of another level that covers it: a coarser
 * one, clipped, or both finer halves.
 */
export function viewData(
  tiles: ReadonlyMap<string, MapTile>,
  from: number,
  to: number,
  level: number,
): ViewData {
  const buckets: MapBucket[] = [];
  const missing: [number, number][] = [];
  let loading = false;

  for (const index of tileIndexes(from, to, level)) {
    const [since, until] = tileRange(level, index);
    const tile = tiles.get(tileKey(level, index));
    if (tile?.status !== "done") loading ||= tile?.status === "loading";
    if (tile?.status === "done") {
      buckets.push(...tile.buckets);
      continue;
    }

    // Coarser tiles cover it whole
    let found = false;
    for (let up = level + 1; up <= MAX_LEVEL && !found; up++) {
      const parent = tiles.get(
        tileKey(up, Math.floor(since / tileDuration(up))),
      );
      if (parent?.status === "done") {
        buckets.push(...clipBuckets(parent.buckets, since, until));
        found = true;
      }
    }
    if (found) continue;

    // Both halves one level finer
    if (level > 0) {
      const halves = [index * 2, index * 2 + 1].map((i) =>
        tiles.get(tileKey(level - 1, i)),
      );
      if (halves.every((h) => h?.status === "done")) {
        for (const h of halves) buckets.push(...h!.buckets);
        continue;
      }
    }

    // A tile still loading shows what it has so far
    if (tile && tile.buckets.length > 0) buckets.push(...tile.buckets);
    else missing.push([since, until]);
  }
  return { buckets, missing, loading };
}
