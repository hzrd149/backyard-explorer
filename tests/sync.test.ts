import { EventStore } from "applesauce-core";
import type { Filter } from "applesauce-core/helpers/filter";
import type { SyncLoaderRelay } from "applesauce-loaders/loaders";
import { from, of, throwError } from "rxjs";
import { describe, expect, it } from "vitest";
import { defaultSyncConfig } from "../src/services/SyncConfig";
import {
  advanceCursor,
  authorRelays,
  CLAIMED,
  incompleteBoundary,
  orderAuthors,
  planInventory,
  runLoader,
  shouldPublishEvent,
  syncAuthors,
} from "../src/services/SyncEngine";

const event = (overrides = {}) => ({
  id: "1".repeat(64),
  pubkey: "a".repeat(64),
  kind: 1,
  created_at: 100,
  content: "",
  tags: [] as string[][],
  sig: "2".repeat(128),
  ...overrides,
});

describe("shouldPublishEvent", () => {
  it("rejects destination-known and excluded events", () => {
    const e = event();
    const filter = { authors: [e.pubkey], kinds: [1], since: 100 };

    expect(shouldPublishEvent(e, filter, [], new Set([e.id]))).toBe(false);
    expect(shouldPublishEvent(e, filter, [1], new Set())).toBe(false);
    expect(shouldPublishEvent({ ...e, kind: 2 }, filter, [], new Set())).toBe(
      false,
    );
    expect(
      shouldPublishEvent({ ...e, created_at: 99 }, filter, [], new Set()),
    ).toBe(false);
    expect(shouldPublishEvent(e, filter, [], new Set())).toBe(true);
  });
});

describe("advanceCursor", () => {
  it("does not skip an older failed publication", () => {
    expect(advanceCursor(100, [120, 140], [130])).toBe(130);
    expect(advanceCursor(100, [120, 140], [110])).toBe(110);
    expect(advanceCursor(100, [120], [])).toBe(120);
    expect(advanceCursor(100, [], [110])).toBe(100);
  });
});

describe("runLoader", () => {
  it("falls back after negentropy failure and respects relay page caps", async () => {
    const store = new EventStore({ verifyEvent: () => true });
    const config = defaultSyncConfig();
    config.sync.pageSize = 500;
    const events = [300, 200, 100].map((created_at, index) =>
      event({ id: String(index + 1).repeat(64), created_at }),
    );
    const requests: Filter[] = [];
    const relay: SyncLoaderRelay = {
      getSupported: () => Promise.resolve([77]),
      getLimitations: () => Promise.resolve({ max_limit: 2 }),
      sync: (_store, _filter, _direction, options) => {
        expect(options?.waitForAuth).toBe(false);
        expect(options?.batchSize).toBe(2);
        return throwError(() => new Error("negentropy unavailable"));
      },
      request: (filters, options) => {
        expect(options?.waitForAuth).toBe(false);
        const filter = Array.isArray(filters) ? filters[0] : filters;
        requests.push(filter);
        return from(
          events
            .filter((e) => e.created_at <= (filter.until ?? Infinity))
            .slice(0, filter.limit),
        );
      },
    };
    try {
      const result = await runLoader(
        { relay: () => relay },
        store,
        ["wss://source.example"],
        { authors: [events[0].pubkey], since: 100 },
        config,
      );
      expect(result.events.map((e) => e.id)).toEqual(events.map((e) => e.id));
      // applesauce-loaders 7.4 pages with an inclusive `until`, so events
      // sharing the boundary second aren't skipped
      expect(requests.map((f) => [f.limit, f.until, f.since])).toEqual([
        [2, undefined, 100],
        [2, 200, 100],
        [2, 100, 100],
      ]);
      const status = result.status.relays["wss://source.example/"];
      expect(status.state).toBe("complete");
      expect(status.method).toBe("request");
      expect(status.fallbackReason?.message).toBe("negentropy unavailable");
      expect(result.status.done).toBe(true);
    } finally {
      store.dispose();
    }
  });

  it("waits for auth when relay AUTH is enabled", async () => {
    const store = new EventStore({ verifyEvent: () => true });
    const config = { ...defaultSyncConfig(), relayAuth: true };
    const seen: unknown[] = [];
    const relay: SyncLoaderRelay = {
      getSupported: () => Promise.resolve([]),
      getLimitations: () => Promise.resolve({ max_limit: 500 }),
      sync: () => {
        throw new Error("should use requests");
      },
      request: (_filters, options) => {
        seen.push(options?.waitForAuth, typeof options?.onAuthRequired);
        return of();
      },
    };
    try {
      await runLoader(
        { relay: () => relay },
        store,
        ["wss://source.example"],
        { authors: ["a".repeat(64)] },
        config,
      );
      expect(seen).toEqual([true, "function"]);
    } finally {
      store.dispose();
    }
  });

  it("deduplicates relays while preserving destination inventory events", async () => {
    const store = new EventStore({ verifyEvent: () => true });
    const e = event();
    store.add(e);
    const relay: SyncLoaderRelay = {
      getSupported: () => Promise.resolve([]),
      getLimitations: () => Promise.resolve({ max_limit: 500 }),
      sync: () => {
        throw new Error("should use requests");
      },
      request: () => of(e, e),
    };
    try {
      const result = await runLoader(
        { relay: () => relay },
        store,
        ["wss://one.example", "wss://two.example"],
        { authors: [e.pubkey] },
        defaultSyncConfig(),
      );
      expect(result.events.map((x) => x.id)).toEqual([e.id]);
      expect(result.status.loaded).toBe(1);
      expect(Object.values(result.status.relays).map((r) => r.state)).toEqual([
        "complete",
        "complete",
      ]);
    } finally {
      store.dispose();
    }
  });

  it("stops when the signal aborts", async () => {
    const store = new EventStore({ verifyEvent: () => true });
    const controller = new AbortController();
    controller.abort();
    const relay: SyncLoaderRelay = {
      getSupported: () => new Promise(() => {}),
      getLimitations: () => new Promise(() => {}),
      sync: () => {
        throw new Error("never");
      },
      request: () => of(),
    };
    try {
      const result = await runLoader(
        { relay: () => relay },
        store,
        ["wss://slow.example"],
        { authors: ["a".repeat(64)] },
        defaultSyncConfig(),
        controller.signal,
      );
      expect(result.events).toEqual([]);
    } finally {
      store.dispose();
    }
  });
});

describe("orderAuthors", () => {
  it("puts never-synced authors first, then the least recently synced", () => {
    const authors = ["a", "b", "c", "d"].map((pubkey) => ({ pubkey }));
    const order = orderAuthors(authors, { a: 300, b: 100, d: 200 });
    expect(order.map((author) => author.pubkey)).toEqual(["c", "b", "d", "a"]);
  });
});

describe("authorRelays", () => {
  it("adds extra relays to the author's outboxes once each", () => {
    expect(
      authorRelays(
        ["wss://a.example/", "wss://shared.example"],
        ["wss://shared.example/", "wss://extra.example"],
        null,
      ),
    ).toEqual([
      "wss://a.example/",
      "wss://shared.example/",
      "wss://extra.example/",
    ]);
  });

  it("caps the outboxes but always keeps extra relays", () => {
    expect(
      authorRelays(
        ["wss://a.example", "wss://b.example"],
        ["wss://extra.example"],
        1,
      ),
    ).toEqual(["wss://a.example/", "wss://extra.example/"]);
  });
});

describe("incompleteBoundary", () => {
  it("reports the earliest second a relay couldn't page through", () => {
    const relay = (incomplete?: number) => ({
      relay: "wss://r.example/",
      state: incomplete ? ("incomplete" as const) : ("complete" as const),
      count: 0,
      ...(incomplete && {
        incomplete: { reason: "boundary" as const, timestamp: incomplete },
      }),
    });
    expect(
      incompleteBoundary({
        relays: { a: relay(), b: relay(300), c: relay(200) },
        loaded: 0,
        done: true,
      }),
    ).toBe(200);
    expect(
      incompleteBoundary({ relays: { a: relay() }, loaded: 0, done: true }),
    ).toBe(undefined);
  });

  it("holds the cursor at the boundary like a failed publication", () => {
    expect(advanceCursor(100, [120, 400], [200])).toBe(200);
  });
});

describe("planInventory", () => {
  it("publishes only to the local relays missing an event", () => {
    const a = event({ id: "a".repeat(64) });
    const b = event({ id: "b".repeat(64) });
    const c = event({ id: "c".repeat(64) });
    const relays = ["ws://one", "ws://two"];
    const inventory = planInventory([
      [a, b],
      [b, c],
    ]);

    expect(inventory.all.map((e) => e.id).sort()).toEqual(
      [a.id, b.id, c.id].sort(),
    );
    // Only events every relay has are left out of the source sync
    expect(inventory.everywhere.map((e) => e.id)).toEqual([b.id]);
    expect(inventory.missing(relays, a.id)).toEqual(["ws://two"]);
    expect(inventory.missing(relays, b.id)).toEqual([]);
    expect(inventory.missing(relays, "d".repeat(64))).toEqual(relays);
  });

  it("matches the single relay case", () => {
    const a = event();
    const inventory = planInventory([[a]]);
    expect(inventory.everywhere).toEqual([a]);
    expect(inventory.missing(["ws://one"], a.id)).toEqual([]);
  });
});

describe("syncAuthors claims", () => {
  it("skips authors another job holds and keeps their cursors", async () => {
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    const config = {
      ...defaultSyncConfig(),
      sources: [
        { type: "pubkey" as const, pubkey: a },
        { type: "pubkey" as const, pubkey: b },
      ],
      destinations: ["ws://localhost:4869/"],
    };
    const state = { version: 1 as const, cursors: { [a]: 50 }, lastSynced: {} };
    const released: string[] = [];
    const results = await syncAuthors(config, state, [], {
      claim: () => false,
      release: (pubkey) => released.push(pubkey),
    });

    expect(results.map((r) => [r.pubkey, r.status, r.errors[0]])).toEqual([
      [a, "skipped", CLAIMED],
      [b, "skipped", CLAIMED],
    ]);
    expect(results[0].cursor).toBe(50);
    expect(released).toEqual([]);
    expect(state.lastSynced).toEqual({});
  });
});
