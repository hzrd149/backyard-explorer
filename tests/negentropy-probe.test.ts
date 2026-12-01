import { describe, expect, it } from "vitest";
import { lastValueFrom, Observable, Subject } from "rxjs";
import type { Filter } from "applesauce-core/helpers";
import {
  compareBounds,
  decodeMessage,
  encodeMessage,
  encodeVarInt,
  histogram,
  MAX_BOUND,
  Mode,
  mergeDetail,
  probeChunked,
  probeTimeline,
  toBuckets,
  type Bound,
  type MessageRange,
  type NegentropySocket,
} from "../src/services/NegentropyProbe";

interface Item {
  ts: number;
  id: Uint8Array;
}

/** Deterministic, unique 32 byte ids */
function makeId(n: number): Uint8Array {
  const id = new Uint8Array(32);
  let x = n + 1;
  for (let i = 0; i < 28; i++) {
    x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x297a2d39;
    id[i] = x & 255;
  }
  new DataView(id.buffer).setUint32(28, n);
  return id;
}

const hex = (id: Uint8Array) =>
  [...id].map((b) => b.toString(16).padStart(2, "0")).join("");

function makeItems(times: number[]): Item[] {
  return times
    .map((ts, i) => ({ ts, id: makeId(i) }))
    .sort((a, b) => compareBounds(a, b));
}

/** The shortest bound between two neighbouring items, like negentropy's getMinimalBound */
function minimalBound(prev: Item, curr: Item): Bound {
  if (prev.ts !== curr.ts) return { ts: curr.ts, id: new Uint8Array(0) };
  let shared = 0;
  while (shared < 32 && prev.id[shared] === curr.id[shared]) shared++;
  return { ts: curr.ts, id: curr.id.slice(0, shared + 1) };
}

/**
 * The relay side of negentropy for messages the probe sends (skips and
 * fingerprints). Fingerprints never match, as with the probe's random ones.
 * `maxIds` stands in for a frame size limit.
 */
function fakeServer(all: Item[], maxIds = Infinity) {
  let items = all;
  const lowerBound = (from: number, bound: Bound) => {
    let i = from;
    while (i < items.length && compareBounds(items[i], bound) < 0) i++;
    return i;
  };

  return (message: string, filter: Filter = {}): string => {
    items = all.filter(
      (i) => i.ts >= (filter.since ?? 0) && i.ts <= (filter.until ?? Infinity),
    );
    const query = decodeMessage(message);
    const out: MessageRange[] = [];
    let prevIndex = 0;
    let prevBound: Bound = { ts: 0, id: new Uint8Array(0) };
    let skip = false;
    let sentIds = 0;
    for (const range of query) {
      const lower = prevIndex;
      const upper = lowerBound(prevIndex, range.upper);
      if (range.mode === Mode.Skip) skip = true;
      else {
        if (skip) {
          out.push({ upper: prevBound, mode: Mode.Skip });
          skip = false;
        }
        const n = upper - lower;
        if (n < 32) {
          const ids: Uint8Array[] = [];
          let end = range.upper;
          for (let i = lower; i < upper; i++) {
            if (sentIds >= maxIds) {
              end = items[i];
              break;
            }
            ids.push(items[i].id);
            sentIds++;
          }
          out.push({ upper: end, mode: Mode.IdList, ids });
          if (end !== range.upper) {
            out.push({
              upper: MAX_BOUND,
              mode: Mode.Fingerprint,
              fingerprint: new Uint8Array(16),
            });
            break;
          }
        } else {
          const per = Math.floor(n / 16);
          const extra = n % 16;
          let cur = lower;
          for (let b = 0; b < 16; b++) {
            cur += per + (b < extra ? 1 : 0);
            const bound =
              b === 15 ? range.upper : minimalBound(items[cur - 1], items[cur]);
            out.push({
              upper: bound,
              mode: Mode.Fingerprint,
              fingerprint: new Uint8Array(16),
            });
          }
        }
      }
      prevIndex = upper;
      prevBound = range.upper;
    }
    return encodeMessage(out);
  };
}

/** A socket wired straight to a fake server, answering on the next microtask */
function fakeSocket(server: (message: string, filter?: Filter) => string) {
  const stats = { rounds: 0, closed: false, opens: [] as Filter[] };
  const incoming = new Subject<unknown[]>();
  let current = "";
  let opened: Filter = {};
  const reply = (message: string) =>
    queueMicrotask(() => {
      stats.rounds++;
      incoming.next(["NEG-MSG", current, server(message, opened)]);
    });
  const socket: NegentropySocket = {
    multiplex: (open, close, filter) =>
      new Observable((sub) => {
        const s = incoming.subscribe((m) => filter(m) && sub.next(m));
        const [, id, f, initial] = open() as [string, string, Filter, string];
        current = id;
        opened = f;
        stats.opens.push(f);
        reply(initial);
        return () => {
          close();
          stats.closed = true;
          s.unsubscribe();
        };
      }),
    send: (message) => reply((message as string[])[2]),
  };
  return { socket, stats };
}

/** 10k events: two bursts a long way apart */
const BURST_A = Array.from({ length: 6000 }, (_, i) => 1_000_000 + i * 10);
const BURST_B = Array.from({ length: 4000 }, (_, i) => 9_000_000 + i * 5);
const TIMES = [...BURST_A, ...BURST_B];

describe("negentropy codec", () => {
  it("encodes varints most significant group first", () => {
    expect(encodeVarInt(0)).toEqual([0]);
    expect(encodeVarInt(127)).toEqual([127]);
    expect(encodeVarInt(128)).toEqual([129, 0]);
    expect(encodeVarInt(1_700_000_000).length).toBe(5);
  });

  it("round trips bounds, modes, prefixes and infinity", () => {
    const ranges: MessageRange[] = [
      { upper: { ts: 0, id: new Uint8Array(0) }, mode: Mode.Skip },
      {
        upper: { ts: 1_700_000_000, id: new Uint8Array([1, 2]) },
        mode: Mode.Fingerprint,
        fingerprint: new Uint8Array(16).fill(7),
      },
      {
        upper: { ts: 1_700_000_000, id: new Uint8Array([1, 3]) },
        mode: Mode.IdList,
        ids: [makeId(1), makeId(2)],
      },
      { upper: MAX_BOUND, mode: Mode.Skip },
    ];
    expect(decodeMessage(encodeMessage(ranges))).toEqual(ranges);
  });
});

describe("probeTimeline", () => {
  it("finds every id when splitting down to single seconds", async () => {
    const items = makeItems(TIMES);
    const { socket, stats } = fakeSocket(fakeServer(items));
    const result = await lastValueFrom(
      probeTimeline(socket, { kinds: [1] }, { resolution: 0 }),
    );
    expect(result.complete).toBe(true);
    const ids = result.ranges.flatMap((r) => r.ids ?? []);
    expect(new Set(ids)).toEqual(new Set(items.map((i) => hex(i.id))));
    expect(result.total).toBe(TIMES.length);
    expect(stats.closed).toBe(true);
    // Every leaf's ids really fall inside its time range
    const times = new Map(items.map((i) => [hex(i.id), i.ts]));
    for (const range of result.ranges)
      for (const id of range.ids ?? []) {
        expect(times.get(id)!).toBeGreaterThanOrEqual(range.lower.ts);
        expect(times.get(id)!).toBeLessThanOrEqual(range.upper.ts);
      }
  });

  it("maps the bursts at a coarse resolution without most ids", async () => {
    const { socket, stats } = fakeSocket(fakeServer(makeItems(TIMES)));
    const result = await lastValueFrom(probeTimeline(socket, {}, { bins: 50 }));
    const ids = result.ranges.reduce((n, r) => n + (r.ids?.length ?? 0), 0);
    expect(ids).toBeLessThan(TIMES.length / 2);
    expect(stats.rounds).toBeLessThan(8);

    const bins = histogram(toBuckets(result), 1_000_000, 9_020_000, 100);
    const sum = bins.reduce((a, b) => a + b, 0);
    expect(sum).toBeGreaterThan(9000);
    expect(sum).toBeLessThan(11000);
    // Burst A sits in bin 0, burst B in the last two; the middle is empty
    const middle = bins.slice(2, 98).reduce((a, b) => a + b, 0);
    expect(middle / sum).toBeLessThan(0.02);
    expect(bins[0] / sum).toBeGreaterThan(0.5);
  });

  it("stops once it has enough ids", async () => {
    const { socket } = fakeSocket(fakeServer(makeItems(TIMES)));
    const result = await lastValueFrom(
      probeTimeline(socket, {}, { resolution: 0, maxIds: 500 }),
    );
    const ids = result.ranges.reduce((n, r) => n + (r.ids?.length ?? 0), 0);
    expect(ids).toBeLessThan(TIMES.length);
    expect(result.complete).toBe(true);
  });

  it("handles a relay that cuts long answers short", async () => {
    const items = makeItems(TIMES);
    const { socket } = fakeSocket(fakeServer(items, 300));
    const result = await lastValueFrom(
      probeTimeline(socket, {}, { resolution: 0 }),
    );
    const ids = result.ranges.flatMap((r) => r.ids ?? []);
    expect(new Set(ids)).toEqual(new Set(items.map((i) => hex(i.id))));
    expect(ids.length).toBe(items.length);
  });

  it("maps an empty result to one empty range", async () => {
    const { socket } = fakeSocket(fakeServer([]));
    const result = await lastValueFrom(probeTimeline(socket, {}));
    expect(result.total).toBe(0);
    expect(result.ranges.every((r) => r.ids?.length === 0)).toBe(true);
  });

  it("errors when the relay rejects negentropy", async () => {
    const socket: NegentropySocket = {
      multiplex: (open, _close, filter) =>
        new Observable((sub) => {
          const [, id] = open() as string[];
          const m = ["NEG-ERR", id, "blocked: disabled"];
          if (filter(m)) queueMicrotask(() => sub.next(m));
        }),
      send: () => {},
    };
    await expect(lastValueFrom(probeTimeline(socket, {}))).rejects.toThrow(
      "blocked",
    );
  });
});

describe("probeChunked", () => {
  // Busy in the last ten days, quiet for years before
  const NOW = 1_700_000_000;
  const times = [
    ...Array.from({ length: 5000 }, (_, i) => NOW - i * 150),
    ...Array.from({ length: 500 }, (_, i) => NOW - 20 * 86400 - i * 86400 * 3),
  ];

  it("maps every event in windows that each hold a bounded number", async () => {
    const items = makeItems(times);
    const byId = new Map(items.map((i) => [hex(i.id), i.ts]));
    const { socket, stats } = fakeSocket(fakeServer(items));
    const result = await lastValueFrom(
      probeChunked(
        socket,
        { kinds: [1] },
        {
          resolution: 0,
          target: 1000,
          pause: 0,
          now: () => NOW,
        },
      ),
    );
    expect(result.complete).toBe(true);
    const ids = result.buckets.flatMap((b) => b.ids ?? []);
    expect(new Set(ids)).toEqual(new Set(items.map((i) => hex(i.id))));

    // The windows are contiguous, newest first, and none is overloaded
    const opens = stats.opens;
    expect(opens[0].until).toBe(NOW);
    expect(opens.at(-1)!.since).toBe(0);
    for (let i = 1; i < opens.length; i++)
      expect(opens[i].until).toBe(opens[i - 1].since! - 1);
    const sizes = opens.map(
      (f) => items.filter((i) => i.ts >= f.since! && i.ts <= f.until!).length,
    );
    // Density shifts can overshoot the target a little, never by the whole set
    expect(Math.max(...sizes)).toBeLessThan(2500);
    expect(opens.length).toBeLessThan(30);
  });

  it("stays inside the filter's own since and until", async () => {
    const { socket, stats } = fakeSocket(fakeServer(makeItems(times)));
    const since = NOW - 5 * 86400;
    const result = await lastValueFrom(
      probeChunked(
        socket,
        { since, until: NOW - 86400 },
        {
          target: 1000,
          pause: 0,
          now: () => NOW,
        },
      ),
    );
    expect(result.complete).toBe(true);
    expect(stats.opens[0].until).toBe(NOW - 86400);
    expect(stats.opens.at(-1)!.since).toBe(since);
    for (const b of result.buckets) {
      expect(b.since).toBeGreaterThanOrEqual(since);
      expect(b.until).toBeLessThanOrEqual(NOW - 86400);
    }
  });
});

describe("histogram", () => {
  it("spreads a bucket's events over the bins it covers", () => {
    const buckets = [{ since: 100, until: 200, count: 40 }];
    expect(histogram(buckets, 100, 300, 4)).toEqual([20, 20, 0, 0]);
  });

  it("scales ranges without ids to a known total", async () => {
    const { socket } = fakeSocket(fakeServer(makeItems(TIMES)));
    const result = await lastValueFrom(probeTimeline(socket, {}, { bins: 20 }));
    const sum = toBuckets(result, 12_345).reduce((n, b) => n + b.count, 0);
    expect(sum).toBeCloseTo(12_345);
  });

  it("swaps in detail for a window and clips buckets across its edges", () => {
    const base = [{ since: 0, until: 100, count: 100 }];
    const detail = [{ since: 40, until: 50, count: 30 }];
    expect(mergeDetail(base, detail, 40, 60)).toEqual([
      { since: 0, until: 40, count: 40 },
      { since: 40, until: 50, count: 30 },
      { since: 60, until: 100, count: 40 },
    ]);
  });
});

describe("against applesauce's negentropy implementation", () => {
  it("maps every id when the reference code plays the relay", async () => {
    // Not in the package exports, so imported by path
    const { Negentropy, NegentropyStorageVector } = await import(
      // @ts-expect-error untyped deep import
      "../node_modules/applesauce-relay/dist/lib/negentropy.js"
    );
    const items = makeItems(TIMES);
    const storage = new NegentropyStorageVector();
    for (const item of items) storage.insert(item.ts, hex(item.id));
    storage.seal();
    const relay = new Negentropy(storage, 50_000);

    const incoming = new Subject<unknown[]>();
    let current = "";
    const reply = (message: string) =>
      relay
        .reconcile(message)
        .then(([out]: [string]) => incoming.next(["NEG-MSG", current, out]));
    const socket: NegentropySocket = {
      multiplex: (open, _close, filter) =>
        new Observable((sub) => {
          const s = incoming.subscribe((m) => filter(m) && sub.next(m));
          const [, id, , initial] = open() as string[];
          current = id;
          reply(initial);
          return () => s.unsubscribe();
        }),
      send: (message) => reply((message as string[])[2]),
    };

    const result = await lastValueFrom(
      probeTimeline(socket, {}, { resolution: 0 }),
    );
    const ids = result.ranges.flatMap((r) => r.ids ?? []);
    expect(ids.length).toBe(items.length);
    expect(new Set(ids)).toEqual(new Set(items.map((i) => hex(i.id))));

    const coarse = await lastValueFrom(probeTimeline(socket, {}, { bins: 50 }));
    expect(Math.abs(coarse.total - TIMES.length) / TIMES.length).toBeLessThan(
      0.1,
    );
  });
});
