import { EventStore } from "applesauce-core";
import type { Filter } from "applesauce-core/helpers/filter";
import type { SyncLoaderRelay } from "applesauce-loaders/loaders";
import { from, of, throwError } from "rxjs";
import { describe, expect, it } from "vitest";
import { defaultSyncConfig } from "../src/services/SyncConfig";
import {
  advanceCursor,
  incompleteBoundary,
  planInventory,
  planBatches,
  planRelayTasks,
  runLoader,
  shouldPublishEvent,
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

describe("planBatches", () => {
  it("groups authors by cursor age and keeps each author's inclusive resume point", () => {
    const now = 1_000_000_000;
    const day = 24 * 60 * 60;
    const cursors: Record<string, number | null> = {
      a: now - 60,
      b: now - 3600,
      c: now - 3 * day,
      d: now - 400 * day,
      e: null,
      f: now - 500 * day,
    };
    const authors = Object.keys(cursors).map((pubkey) => ({ pubkey }));
    const batches = planBatches(authors, (pubkey) => cursors[pubkey], 10, now);

    expect(
      batches.map((b) => [b.since, b.authors.map((a) => a.pubkey)]),
    ).toEqual([
      [now - 3600, ["a", "b"]],
      [now - 3 * day, ["c"]],
      [now - 500 * day, ["d", "f"]],
      [null, ["e"]],
    ]);
    for (const batch of batches) {
      for (const author of batch.authors) {
        const cursor = cursors[author.pubkey];
        if (cursor !== null) expect(batch.since! <= cursor).toBe(true);
      }
    }
  });

  it("splits large cohorts into batches", () => {
    const authors = Array.from({ length: 5 }, (_, i) => ({
      pubkey: String(i),
    }));
    const batches = planBatches(authors, () => null, 2);
    expect(batches.map((b) => b.authors.length)).toEqual([2, 2, 1]);
  });
});

describe("planRelayTasks", () => {
  it("groups authors by relay and always adds extra relays", () => {
    const outboxes = new Map([
      ["a", ["wss://shared.example/", "wss://a.example/"]],
      ["b", ["wss://shared.example"]],
      ["c", []],
    ]);
    const tasks = planRelayTasks(outboxes, ["wss://extra.example"], {
      maxConnections: null,
      maxRelaysPerUser: null,
    });
    expect(tasks.map((t) => [t.relay, t.authors])).toEqual([
      ["wss://extra.example/", ["a", "b", "c"]],
      ["wss://shared.example/", ["a", "b"]],
      ["wss://a.example/", ["a"]],
    ]);
  });

  it("narrows outboxes with optimal relay selection but keeps extra relays", () => {
    const outboxes = new Map([
      ["a", ["wss://shared.example", "wss://a.example"]],
      ["b", ["wss://shared.example", "wss://b.example"]],
    ]);
    const tasks = planRelayTasks(outboxes, ["wss://extra.example"], {
      maxConnections: null,
      maxRelaysPerUser: 1,
    });
    expect(tasks.map((t) => [t.relay, t.authors])).toEqual([
      ["wss://extra.example/", ["a", "b"]],
      ["wss://shared.example/", ["a", "b"]],
    ]);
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
