import { describe, expect, it } from "vitest";
import {
  clipBuckets,
  HOUR,
  tileDuration,
  tileIndexes,
  tileKey,
  tileLevel,
  tileRange,
  viewData,
  type MapTile,
} from "../src/services/MapTiles";

const DAY = 24 * HOUR;

function tile(
  level: number,
  index: number,
  status: MapTile["status"],
  count = 10,
): MapTile {
  const [since, until] = tileRange(level, index);
  return {
    level,
    index,
    since,
    until,
    status,
    buckets: [{ since, until, count }],
  };
}

describe("tiles", () => {
  it("picks a level that splits a view into two to four tiles", () => {
    for (const span of [
      HOUR,
      6 * HOUR,
      DAY,
      30 * DAY,
      365 * DAY,
      5 * 365 * DAY,
    ]) {
      const level = tileLevel(span);
      const n = span / tileDuration(level);
      if (level > 0) {
        expect(n).toBeGreaterThanOrEqual(2);
        expect(n).toBeLessThanOrEqual(4);
      }
    }
    expect(tileLevel(10)).toBe(0);
  });

  it("aligns tiles so neighbours meet and a parent covers two children", () => {
    const [s0, u0] = tileRange(3, 10);
    const [s1] = tileRange(3, 11);
    expect(s1).toBe(u0 + 1);
    expect(tileRange(4, 5)[0]).toBe(s0);
    expect(tileRange(4, 5)[1]).toBe(tileRange(3, 11)[1]);
    expect(tileIndexes(s0, s1 + 5, 3)).toEqual([10, 11]);
  });

  it("clips buckets across a range's edges by length", () => {
    expect(
      clipBuckets(
        [
          { since: 0, until: 100, count: 100 },
          { since: 150, until: 150, count: 1 },
          { since: 300, until: 400, count: 5 },
        ],
        50,
        200,
      ),
    ).toEqual([
      { since: 50, until: 100, count: 50 },
      { since: 150, until: 150, count: 1 },
    ]);
  });
});

describe("viewData", () => {
  const level = 2;
  const d = tileDuration(level);
  const from = 100 * d;
  const to = 102 * d - 1;

  it("draws loaded tiles and reports the rest as missing", () => {
    const tiles = new Map([[tileKey(level, 100), tile(level, 100, "done")]]);
    const data = viewData(tiles, from, to, level);
    expect(data.buckets).toHaveLength(1);
    expect(data.missing).toEqual([tileRange(level, 101)]);
    expect(data.loading).toBe(false);
  });

  it("borrows from a coarser tile, clipped, while a tile loads", () => {
    const tiles = new Map([
      [tileKey(level, 101), tile(level, 101, "loading", 0)],
      [tileKey(level + 1, 50), tile(level + 1, 50, "done", 40)],
    ]);
    tiles.get(tileKey(level, 101))!.buckets = [];
    const data = viewData(tiles, from, to, level);
    expect(data.loading).toBe(true);
    expect(data.missing).toEqual([]);
    const total = data.buckets.reduce((n, b) => n + b.count, 0);
    expect(total).toBeCloseTo(40, 0);
  });

  it("uses both finer halves when they are loaded", () => {
    const tiles = new Map([
      [tileKey(level, 100), tile(level, 100, "done")],
      [tileKey(level - 1, 202), tile(level - 1, 202, "done", 3)],
      [tileKey(level - 1, 203), tile(level - 1, 203, "done", 4)],
    ]);
    const data = viewData(tiles, from, to, level);
    expect(data.missing).toEqual([]);
    expect(data.buckets.reduce((n, b) => n + b.count, 0)).toBe(17);
  });
});
