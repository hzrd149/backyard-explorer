import { describe, expect, it } from "vitest";
import {
  BlobInventory,
  InventoryFormatError,
  parseInventory,
} from "../src/services/BlobInventory";
import { SyncMediaCache } from "../src/services/SyncMediaCache";

// Test vectors from BUD-14 (hzrd149/blossom#120)
const EMPTY_HASH =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const HELLO_HASH =
  "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const ABSENT_HASH =
  "486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7";
const TWO_HASHES =
  "424c4d460101030000f1536500000000020000000000000040000000000000000820044002800000";
// Same hashes with m = 72
const NON_POWER_OF_TWO =
  "424c4d460101030000f153650000000002000000000000004800000000000000884020020000040000";
const EMPTY =
  "424c4d460101010000f15365000000000000000000000000080000000000000000";

const hex = (value: string) =>
  Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16));

describe("parseInventory", () => {
  it("reads the two-hash vector", () => {
    const filter = parseInventory(hex(TWO_HASHES));
    expect(filter.snapshotAt).toBe(1700000000);
    expect(filter.count).toBe(2);
    expect(filter.has(EMPTY_HASH)).toBe(true);
    expect(filter.has(HELLO_HASH.toUpperCase())).toBe(true);
    expect(filter.has(ABSENT_HASH)).toBe(false);
  });

  it("doesn't wrap probe arithmetic at 64 bits", () => {
    // A 64-bit wrap would test position 5 instead of 21
    const filter = parseInventory(hex(NON_POWER_OF_TWO));
    expect(filter.has(EMPTY_HASH)).toBe(true);
    expect(filter.has(HELLO_HASH)).toBe(true);
  });

  it("finds nothing in an empty inventory", () => {
    const filter = parseInventory(hex(EMPTY));
    expect(filter.count).toBe(0);
    expect(filter.has(EMPTY_HASH)).toBe(false);
  });

  it("rejects malformed representations", () => {
    const valid = hex(TWO_HASHES);
    const variant = (offset: number, byte: number) => {
      const copy = valid.slice();
      copy[offset] = byte;
      return copy;
    };
    for (const bytes of [
      valid.subarray(0, 39), // truncated
      new Uint8Array([...valid, 0]), // oversized
      variant(0, 0x41), // magic
      variant(4, 2), // version
      variant(5, 2), // algorithm
      variant(6, 0), // k
      variant(6, 33),
      variant(7, 1), // reserved
      variant(24, 0x41), // m not a multiple of 8
    ]) {
      expect(() => parseInventory(bytes)).toThrow(InventoryFormatError);
    }
  });
});

describe("BlobInventory", () => {
  const BASE = "http://localhost:24242";

  function server(responses: (() => Response)[]) {
    const requests: RequestInit[] = [];
    const fetch = async (input: string | URL, init?: RequestInit) => {
      expect(new URL(input).pathname).toBe("/inventory");
      requests.push(init ?? {});
      const next = responses.shift();
      if (!next) throw new TypeError("Failed to fetch");
      return next();
    };
    return { fetch, requests };
  }

  it("revalidates with the ETag once max-age passes", async () => {
    let now = 0;
    const { fetch, requests } = server([
      () =>
        new Response(hex(TWO_HASHES), {
          headers: { ETag: '"a"', "Cache-Control": "public, max-age=60" },
        }),
      () => new Response(null, { status: 304, headers: { ETag: '"a"' } }),
    ]);
    const inventory = new BlobInventory(BASE, { fetch, now: () => now });

    expect(await inventory.check(EMPTY_HASH)).toEqual({
      present: true,
      source: "filter",
    });
    expect((await inventory.check(ABSENT_HASH))?.present).toBe(false);
    expect(requests).toHaveLength(1);

    now = 61_000;
    expect((await inventory.check(EMPTY_HASH))?.present).toBe(true);
    expect(requests).toHaveLength(2);
    expect(new Headers(requests[1].headers).get("If-None-Match")).toBe('"a"');
  });

  it("is unavailable, not empty, when the server lacks BUD-14", async () => {
    const { fetch } = server([() => new Response("nope", { status: 404 })]);
    const inventory = new BlobInventory(BASE, { fetch });
    expect(await inventory.check(EMPTY_HASH)).toBeUndefined();
    // Observations still count without a filter
    inventory.record(EMPTY_HASH, false);
    expect(inventory.lookup(EMPTY_HASH)).toEqual({
      present: false,
      source: "recent",
    });
  });

  it("refuses inventories over the size limit", async () => {
    const { fetch } = server([() => new Response(hex(TWO_HASHES))]);
    const inventory = new BlobInventory(BASE, { fetch, maxBytes: 39 });
    expect(await inventory.load()).toBeUndefined();
  });

  it("counts blobs stored after the snapshot", async () => {
    const { fetch } = server([() => new Response(hex(EMPTY))]);
    const inventory = new BlobInventory(BASE, { fetch });
    await inventory.load();
    expect(inventory.has(ABSENT_HASH)).toBe(false);
    inventory.markStored(ABSENT_HASH);
    expect(inventory.has(ABSENT_HASH)).toBe(true);
  });

  it("prefers a recent miss over the filter, until it expires", async () => {
    let now = 0;
    const { fetch } = server([() => new Response(hex(TWO_HASHES))]);
    const inventory = new BlobInventory(BASE, { fetch, now: () => now });
    await inventory.load();
    inventory.record(EMPTY_HASH, false);
    expect(inventory.lookup(EMPTY_HASH)).toEqual({
      present: false,
      source: "recent",
    });
    now = 5 * 60_000 + 1;
    expect(inventory.lookup(EMPTY_HASH)).toEqual({
      present: true,
      source: "filter",
    });
  });

  it("evicts the least recently used observation", () => {
    const inventory = new BlobInventory(BASE, { recentLimit: 2 });
    inventory.record(EMPTY_HASH, true);
    inventory.record(HELLO_HASH, true);
    inventory.lookup(EMPTY_HASH); // now most recent
    inventory.record(ABSENT_HASH, false);
    expect(inventory.has(EMPTY_HASH)).toBe(true);
    expect(inventory.has(HELLO_HASH)).toBeUndefined();
    expect(inventory.has(ABSENT_HASH)).toBe(false);
  });

  it("drops observations a newer snapshot includes", async () => {
    let now = 0;
    const { fetch } = server([() => new Response(hex(TWO_HASHES))]);
    const inventory = new BlobInventory(BASE, { fetch, now: () => now });
    inventory.record(EMPTY_HASH, false); // observed long before the snapshot
    now = 1700000000 * 1000;
    inventory.record(HELLO_HASH, false); // too close to the cutoff to drop
    await inventory.load();
    expect(inventory.lookup(EMPTY_HASH)?.source).toBe("filter");
    expect(inventory.lookup(HELLO_HASH)?.source).toBe("recent");
  });
});

describe("SyncMediaCache with an inventory", () => {
  it("skips blobs the cache already lists", async () => {
    const puts: string[] = [];
    const inventory = new BlobInventory("http://localhost:24242", {
      fetch: async () => new Response(hex(TWO_HASHES)),
    });
    await inventory.load();
    const cache = new SyncMediaCache("http://localhost:24242", {
      inventory,
      fetch: async (input, init) => {
        puts.push(`${init?.method} ${new URL(input).pathname}`);
        return new Response(null, { status: 201 });
      },
    });

    for (const sha256 of [EMPTY_HASH, ABSENT_HASH])
      cache.enqueueReference({ sha256, urls: [], servers: [], authors: [] });
    expect((await cache.drain()).cached).toBe(2);
    expect(puts).toEqual([`PUT /${ABSENT_HASH}`]);
    expect(inventory.has(ABSENT_HASH)).toBe(true);
  });
});
