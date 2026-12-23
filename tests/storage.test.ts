import { createHash } from "node:crypto";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  JsonValue,
  KvBackend,
  KvNamespace,
} from "../src/services/storage/KvBackend";
import { chunks, MAX_BATCH } from "../src/services/storage/KvBackend";
import { KvMap } from "../src/services/storage/KvMap";
import { KvLoader, LookupTimeoutError } from "../src/services/storage/KvLoader";
import {
  cleanOverrides,
  DEFAULT_NAMESPACES,
  namespaceFor,
} from "../src/services/storage/Namespaces";

const PUBKEY = "a".repeat(64);
const OTHER = "b".repeat(64);
const HASH = "c".repeat(64);

/** A backend held in memory, recording the calls made to it */
class MemoryBackend implements KvBackend {
  readonly kind = "local";
  readonly data = new Map<string, Map<string, JsonValue>>();
  readonly calls: string[] = [];
  fail = false;
  /** Holds reads until it resolves */
  delay: Promise<void> = Promise.resolve();

  ns(name: string): Map<string, JsonValue> {
    let map = this.data.get(name);
    if (!map) this.data.set(name, (map = new Map()));
    return map;
  }

  namespace(name: string): KvNamespace {
    const backend = this;
    return {
      async *entries() {
        backend.calls.push(`scan ${name}`);
        yield* backend.ns(name).entries();
      },
      async getMany(keys) {
        backend.calls.push(`get ${name} ${keys.length}`);
        if (backend.fail) throw new Error("offline");
        await backend.delay;
        return keys.map((key) => backend.ns(name).get(key));
      },
      async hasEntries() {
        backend.calls.push(`has ${name}`);
        return backend.ns(name).size > 0;
      },
      async setMany(entries) {
        backend.calls.push(`set ${name} ${entries.length}`);
        if (backend.fail) throw new Error("offline");
        for (const [key, value] of entries) backend.ns(name).set(key, value);
      },
      async deleteMany(keys) {
        if (!keys.length) return;
        backend.calls.push(`delete ${name} ${keys.length}`);
        if (backend.fail) throw new Error("offline");
        for (const key of keys) backend.ns(name).delete(key);
      },
      async clear() {
        backend.calls.push(`clear ${name}`);
        if (backend.fail) throw new Error("offline");
        backend.ns(name).clear();
      },
    };
  }

  async close() {}
}

function stubLocalStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, String(v)),
    removeItem: (k: string) => data.delete(k),
  });
  return data;
}

describe("namespaces", () => {
  it("defaults each group under the app prefix", () => {
    expect(namespaceFor("pins")).toBe("backyard-explorer/pins");
    expect(namespaceFor("pins", { pins: "  " })).toBe(DEFAULT_NAMESPACES.pins);
    expect(namespaceFor("pins", { pins: "mine" })).toBe("mine");
  });

  it("drops defaults and refuses shared namespaces", () => {
    expect(
      cleanOverrides({ pins: DEFAULT_NAMESPACES.pins, sync: "s" }),
    ).toEqual({ sync: "s" });
    expect(() => cleanOverrides({ pins: "x", history: "x" })).toThrow(
      "can't share",
    );
    expect(() => cleanOverrides({ pins: "x".repeat(256) })).toThrow();
  });
});

describe("KvMap", () => {
  let backend: MemoryBackend;
  let map: KvMap;

  beforeEach(() => {
    vi.useFakeTimers();
    backend = new MemoryBackend();
    map = new KvMap("test", async () => backend.namespace("test"));
  });
  afterEach(() => vi.useRealTimers());

  it("applies changes at once and writes them in one batch", async () => {
    for (let i = 0; i < 300; i++) map.set(`k${i}`, i);
    map.delete("k0");
    expect(map.get("k1")).toBe(1);
    expect(map.has("k0")).toBe(false);
    expect(map.pendingWrites()).toBe(300);
    await vi.advanceTimersByTimeAsync(400);
    expect(backend.calls).toEqual(["set test 299", "delete test 1"]);
    expect(backend.ns("test").size).toBe(299);
    expect(map.pendingWrites()).toBe(0);
  });

  describe("debounced writes", () => {
    beforeEach(() => {
      map = new KvMap("test", async () => backend.namespace("test"), {
        delayMs: 2_000,
        maxDelayMs: 15_000,
        retryMs: 5_000,
      });
    });

    it("waits for changes to pause", async () => {
      for (let i = 0; i < 5; i++) {
        map.set("a", i);
        await vi.advanceTimersByTimeAsync(1_500);
      }
      expect(backend.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(500);
      expect(backend.calls).toEqual(["set test 1"]);
      expect(backend.ns("test").get("a")).toBe(4);
    });

    it("writes a steady stream of changes once per maximum delay", async () => {
      for (let i = 0; i < 30; i++) {
        map.set(`k${i}`, i);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(backend.calls).toEqual(["set test 15", "set test 15"]);
    });

    it("doesn't retry sooner when changes arrive after a failure", async () => {
      backend.fail = true;
      map.set("a", 1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(backend.calls).toHaveLength(1);
      backend.fail = false;
      map.set("b", 2);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(backend.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(backend.calls).toEqual(["set test 1", "set test 2"]);
      expect(map.pendingWrites()).toBe(0);
    });
  });

  it("keeps failed writes queued and retries them", async () => {
    backend.fail = true;
    map.set("a", 1);
    await expect(map.flush()).rejects.toThrow("offline");
    expect(map.lastError()).toBe("offline");
    expect(map.pendingWrites()).toBe(1);
    map.set("b", 2);
    backend.fail = false;
    await map.flush();
    expect(Object.fromEntries(backend.ns("test"))).toEqual({ a: 1, b: 2 });
    expect(map.lastError()).toBeUndefined();
  });

  it("drops a failed write that a later clear replaced", async () => {
    backend.ns("test").set("old", 1);
    backend.fail = true;
    map.set("a", 1);
    await expect(map.flush()).rejects.toThrow();
    map.clear();
    backend.fail = false;
    await map.flush();
    expect(backend.ns("test").size).toBe(0);
  });

  it("refuses values over 32 KiB", () => {
    expect(() => map.set("big", "x".repeat(40_000))).toThrow("32 KiB");
    expect(map.has("big")).toBe(false);
  });

  it("splits large values into parts and reads them back", async () => {
    const pubkeys = Array.from({ length: 2000 }, (_, i) =>
      i.toString(16).padStart(64, "0"),
    );
    map.setLarge("members", pubkeys);
    expect(map.getLarge("members")).toEqual(pubkeys);
    await map.flush();
    const reloaded = new KvMap("test", async () => backend.namespace("test"));
    await reloaded.load();
    expect(reloaded.getLarge("members")).toEqual(pubkeys);
    expect(KvMap.isPartKey("members#3")).toBe(true);

    reloaded.setLarge("members", ["small"]);
    await reloaded.flush();
    expect([...backend.ns("test").keys()]).toEqual(["members"]);
  });

  it("writes only changed entries when replacing them all", async () => {
    map.set("a", { n: 1 });
    map.set("b", { n: 2 });
    await map.flush();
    backend.calls.length = 0;
    map.replaceAll({ a: { n: 1 }, c: { n: 3 } });
    await map.flush();
    expect(backend.calls).toEqual(["set test 1", "delete test 1"]);
    expect(map.keys().sort()).toEqual(["a", "c"]);
  });

  it("commits writes before applying them in memory", async () => {
    backend.fail = true;
    await expect(map.commit([["a", 1]])).rejects.toThrow();
    expect(map.has("a")).toBe(false);
    backend.fail = false;
    await map.commit([["a", 1]]);
    expect(map.get("a")).toBe(1);
  });
});

describe("KvMap partial loading", () => {
  let backend: MemoryBackend;

  beforeEach(() => {
    backend = new MemoryBackend();
  });

  it("reads chosen keys in one request without scanning", async () => {
    const data = backend.ns("test");
    for (let i = 0; i < 50; i++) data.set(`k${i}`, i);
    const map = new KvMap("test", async () => backend.namespace("test"));
    await map.loadKeys(["k1", "k2", "absent"]);
    expect(backend.calls).toEqual(["get test 3"]);
    expect(map.get("k1")).toBe(1);
    expect(map.has("absent")).toBe(false);
    expect(map.isLoaded()).toBe(false);
  });

  it("reads a large value's parts in a second request", async () => {
    const writer = new KvMap("test", async () => backend.namespace("test"));
    const value = Array.from({ length: 2000 }, (_, i) => `item-${i}`);
    writer.setLarge("big", value);
    await writer.flush();
    backend.calls.length = 0;
    const map = new KvMap("test", async () => backend.namespace("test"));
    await map.loadKeys(["big"], true);
    expect(
      backend.calls.map((c) => c.split(" ").slice(0, 2).join(" ")),
    ).toEqual(["get test", "get test"]);
    expect(map.getLarge("big")).toEqual(value);
  });

  it("keeps changes made before a full load", async () => {
    backend.ns("test").set("a", 1);
    backend.ns("test").set("b", 2);
    const map = new KvMap("test", async () => backend.namespace("test"), {
      delayMs: 10_000,
    });
    map.set("a", 10);
    map.delete("b");
    await map.ensureLoaded();
    await map.ensureLoaded();
    expect(backend.calls.filter((c) => c.startsWith("scan"))).toHaveLength(1);
    expect(Object.fromEntries(map.entries())).toEqual({ a: 10 });
  });
});

describe("KvLoader", () => {
  let backend: MemoryBackend;
  const ns = () => Promise.resolve(backend.namespace("pins"));

  beforeEach(() => {
    vi.useFakeTimers();
    backend = new MemoryBackend();
    backend.ns("pins").set("a", 1);
    backend.ns("pins").set("b", 2);
  });
  afterEach(() => vi.useRealTimers());

  it("gathers lookups made together into one read", async () => {
    const loader = new KvLoader("pins", ns, { batchDelayMs: 20 });
    const reads = Promise.all([
      loader.get("a"),
      loader.get("b"),
      loader.get("a"),
      loader.get("missing"),
    ]);
    loader.request("b");
    await vi.advanceTimersByTimeAsync(20);
    expect(await reads).toEqual([1, 2, 1, undefined]);
    expect(backend.calls).toEqual(["get pins 3"]);
    // Answers, absent ones too, are cached
    expect(await loader.get("missing")).toBeUndefined();
    expect(loader.peek("a")).toEqual({ state: "found", value: 1 });
    expect(backend.calls).toHaveLength(1);
  });

  it("splits reads to the batch size and limits reads at once", async () => {
    let release!: () => void;
    backend.delay = new Promise((r) => (release = r));
    const loader = new KvLoader("pins", ns, {
      batchDelayMs: 0,
      maxBatch: 2,
      maxInFlight: 1,
    });
    const reads = ["a", "b", "c", "d", "e"].map((k) => loader.get(k));
    await vi.advanceTimersByTimeAsync(0);
    expect(backend.calls).toEqual(["get pins 2"]);
    release();
    await Promise.all(reads);
    expect(backend.calls).toEqual(["get pins 2", "get pins 2", "get pins 1"]);
  });

  it("fails lookups past the deadline but keeps a late answer", async () => {
    let release!: () => void;
    backend.delay = new Promise((r) => (release = r));
    const loader = new KvLoader("pins", ns, {
      batchDelayMs: 0,
      timeoutMs: 1_000,
      retryAfterMs: 60_000,
    });
    const read = loader.get("a");
    const failed = expect(read).rejects.toBeInstanceOf(LookupTimeoutError);
    await vi.advanceTimersByTimeAsync(1_000);
    await failed;
    // A background lookup isn't retried straight after a failure
    loader.request("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(backend.calls).toEqual(["get pins 1"]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(loader.peek("a")).toEqual({ state: "found", value: 1 });
  });

  it("forgets the least recently used answers", async () => {
    for (const key of ["c", "d"]) backend.ns("pins").set(key, key);
    const forgotten: string[] = [];
    const loader = new KvLoader("pins", ns, { batchDelayMs: 0, cacheSize: 2 });
    loader.onChange((key, value) => value === undefined && forgotten.push(key));
    const load = (key: string) => {
      const read = loader.get(key);
      void vi.advanceTimersByTimeAsync(0);
      return read;
    };
    await load("a");
    await load("b");
    loader.peek("a");
    await load("c");
    expect(forgotten).toEqual(["b"]);
    expect(loader.peek("b")).toEqual({ state: "unknown" });
    expect(loader.peek("a").state).toBe("found");
  });

  it("prefers writes to reads that were in flight", async () => {
    let release!: () => void;
    backend.delay = new Promise((r) => (release = r));
    const loader = new KvLoader("pins", ns, { batchDelayMs: 0 });
    const read = loader.get("a");
    await vi.advanceTimersByTimeAsync(0);
    loader.set("a", 99);
    release();
    expect(await read).toBe(99);
    await loader.flush();
    expect(backend.ns("pins").get("a")).toBe(99);
  });

  it("knows every key is absent after a clear", async () => {
    const loader = new KvLoader("pins", ns, { batchDelayMs: 0 });
    loader.clear();
    expect(await loader.get("a")).toBeUndefined();
    await loader.flush();
    expect(backend.calls).toEqual(["clear pins"]);
  });
});

describe("remote call limit", () => {
  it("runs at most the limit of calls at once", async () => {
    const { limitCalls } = await import("../src/services/storage/CvmKvBackend");
    let active = 0;
    let most = 0;
    const call = limitCalls(async <T>() => {
      active++;
      most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return undefined as T;
    }, 3);
    await Promise.all(Array.from({ length: 10 }, () => call("scan", {})));
    expect(most).toBe(3);
  });
});

describe("copying between backends", () => {
  it("copies every group, merging or replacing", async () => {
    vi.resetModules();
    const { copyStorage } =
      await import("../src/services/storage/StorageManager");
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    local.ns(DEFAULT_NAMESPACES.pins).set(PUBKEY, HASH);
    local.ns(DEFAULT_NAMESPACES.settings).set("config", { nip50: {} });
    remote.ns("my-pins").set(OTHER, HASH);

    const progress: number[] = [];
    const copied = await copyStorage(
      { backend: local },
      { backend: remote, namespaces: { pins: "my-pins" } },
      "merge",
      (p) => progress.push(p.copied),
    );
    expect(copied).toBe(2);
    expect(progress.at(-1)).toBe(2);
    expect([...remote.ns("my-pins").keys()].sort()).toEqual([PUBKEY, OTHER]);
    expect(remote.ns(DEFAULT_NAMESPACES.settings).get("config")).toEqual({
      nip50: {},
    });

    await copyStorage(
      { backend: local },
      { backend: remote, namespaces: { pins: "my-pins" } },
      "replace",
    );
    expect([...remote.ns("my-pins").keys()]).toEqual([PUBKEY]);
  });

  it("carries sync sources to a remote and keeps edits there", async () => {
    vi.useFakeTimers();
    try {
      vi.resetModules();
      const { copyStorage } =
        await import("../src/services/storage/StorageManager");
      const { REMOTE_WRITE_DELAY_MS } =
        await import("../src/services/storage/KvWriter");
      const ns = DEFAULT_NAMESPACES.sync;
      const sources = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
          pubkey: i.toString(16).padStart(64, "0"),
          label: `source ${i}`,
        }));
      const local = new MemoryBackend();
      const remote = new MemoryBackend();
      // The remote already holds an older, longer config
      const stale = new KvMap("sync", async () => remote.namespace(ns));
      stale.setLarge("config", { sources: sources(400) } as JsonValue);
      await stale.flush();

      const here = new KvMap("sync", async () => local.namespace(ns));
      here.setLarge("config", { sources: sources(150) } as JsonValue);
      await here.flush();
      expect(local.ns(ns).has("config#0")).toBe(true);

      await copyStorage({ backend: local }, { backend: remote }, "merge");

      // Startup on the remote reads the config and its parts by key
      const read = async () => {
        const map = new KvMap("sync", async () => remote.namespace(ns));
        await map.loadKeys(["config"], true);
        return map;
      };
      const there = await read();
      expect(there.getLarge("config")).toEqual({ sources: sources(150) });

      // Edits there reach the remote after the write delay
      there.setLarge("config", { sources: sources(10) } as JsonValue);
      there.setLarge("config", { sources: sources(200) } as JsonValue);
      remote.calls.length = 0;
      await vi.advanceTimersByTimeAsync(REMOTE_WRITE_DELAY_MS);
      expect(remote.calls.filter((c) => c.startsWith("set"))).toHaveLength(1);
      expect((await read()).getLarge("config")).toEqual({
        sources: sources(200),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes a large value's marker after its parts", async () => {
    const backend = new MemoryBackend();
    const order: string[] = [];
    const ns = backend.namespace("sync");
    const map = new KvMap("sync", async () => ({
      ...ns,
      async setMany(entries) {
        order.push(...entries.map(([key]) => key));
        await ns.setMany(entries);
      },
    }));
    // A short value, then a long one before the first is written: the
    // marker key was queued first, but must still go out last
    map.setLarge("config", "short");
    map.setLarge("config", "x".repeat(20_000));
    await map.flush();
    expect(order.at(-1)).toBe("config");
    expect(map.getLarge("config")).toBe("x".repeat(20_000));
  });

  it("splits batches to cvm-kv's limit", () => {
    expect(
      chunks(Array.from({ length: 300 }), MAX_BATCH).map((c) => c.length),
    ).toEqual([128, 128, 44]);
  });
});

describe("local storage", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.resetModules();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("moves pins from the old blob-pins store", async () => {
    const urlHash = createHash("sha256")
      .update("https://example.com/cat.jpg")
      .digest("hex");
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("backyard-explorer", 2);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore("blob-pins", {
          keyPath: "urlHash",
        });
        store.put({ urlHash, sha256: HASH.toUpperCase() });
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });

    const { initStorage, pinStorage } =
      await import("../src/services/storage/StorageManager");
    await initStorage();
    expect(await pinStorage().get(urlHash)).toBe(HASH);
  });

  it("moves localStorage data in once, keeping device settings", async () => {
    const stored = stubLocalStorage({
      "nostrdb-config": JSON.stringify({
        localRelays: ["ws://localhost:4869/"],
        corsProxyTemplate: "https://proxy/?{url}",
        lookupProviders: ["nip50"],
        autoPinMedia: false,
      }),
      "sync-config": JSON.stringify({ version: 1, sources: [] }),
      "sync-state": JSON.stringify({
        version: 1,
        cursors: { [PUBKEY]: 10, [OTHER]: null },
        lastSynced: { [PUBKEY]: 20 },
      }),
      "sync-author-results": JSON.stringify({ [PUBKEY]: { imported: 3 } }),
      "sync-list-members": JSON.stringify({ "list-a": [PUBKEY] }),
      "sync-history": JSON.stringify([{ id: "run" }]),
      "backyard-explorer:history": JSON.stringify(["kind:1"]),
      "backyard-explorer:result-filters": JSON.stringify({ hideNsfw: true }),
      "timeline-map": "off",
      "timeline-map-span": "3600",
      "image-cors-proxy:https://a.example": "1",
    });

    const { initStorage, storageMap } =
      await import("../src/services/storage/StorageManager");
    await initStorage();

    expect(storageMap("settings").get("config")).toEqual({
      lookupProviders: ["nip50"],
      autoPinMedia: false,
    });
    expect(storageMap("settings").get("result-filters")).toEqual({
      hideNsfw: true,
    });
    expect(storageMap("settings").get("timeline-map")).toBe(false);
    expect(storageMap("settings").get("timeline-map-span")).toBe(3600);
    expect(storageMap("history").get("queries")).toEqual(["kind:1"]);
    expect(storageMap("sync").getLarge("config")).toEqual({
      version: 1,
      sources: [],
    });
    expect(storageMap("sync").getLarge("history")).toEqual([{ id: "run" }]);
    // List members now live on the local relays, so they aren't moved
    expect(storageMap("sync").has("members:list-a")).toBe(false);
    expect(storageMap("sync-cursors").get(PUBKEY)).toEqual({
      cursor: 10,
      lastSynced: 20,
    });
    expect(storageMap("sync-cursors").get(OTHER)).toEqual({ cursor: null });
    expect(storageMap("sync-results").get(PUBKEY)).toEqual({ imported: 3 });

    expect(JSON.parse(stored.get("nostrdb-config")!)).toEqual({
      localRelays: ["ws://localhost:4869/"],
      corsProxyTemplate: "https://proxy/?{url}",
    });
    expect(stored.has("sync-state")).toBe(false);
    expect(stored.has("backyard-explorer:history")).toBe(false);
    expect(stored.get("image-cors-proxy:https://a.example")).toBe("1");
    expect(stored.get("kv-migrated-v1")).toBe("1");

    // The moved data is in IndexedDB, and stores read it back
    vi.resetModules();
    const again = await import("../src/services/storage/StorageManager");
    await again.initStorage();
    // Sync's groups are read only once Sync is used
    await again.loadStorageGroups(["sync-cursors"]);
    const { loadSyncState } = await import("../src/services/SyncConfig");
    expect(loadSyncState()).toEqual({
      version: 1,
      cursors: { [PUBKEY]: 10, [OTHER]: null },
      lastSynced: { [PUBKEY]: 20 },
    });
    const { getConfig } = await import("../src/services/ConfigService");
    expect(getConfig()).toMatchObject({
      localRelays: ["ws://localhost:4869/"],
      lookupProviders: ["nip50"],
      autoPinMedia: false,
    });
  });
});

describe("startup reads", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.resetModules();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reads only known keys before the app renders", async () => {
    stubLocalStorage({ "kv-migrated-v1": "1" });
    const getAll = vi.spyOn(IDBObjectStore.prototype, "getAll");
    const { initStorage, loadStorageGroups, storageMap } =
      await import("../src/services/storage/StorageManager");
    await initStorage();
    expect(getAll).not.toHaveBeenCalled();
    expect(storageMap("sync").isLoaded()).toBe(false);

    await loadStorageGroups(["sync", "sync-cursors"]);
    expect(getAll).toHaveBeenCalledTimes(2);
    expect(storageMap("sync").isLoaded()).toBe(true);
  });
});

describe("app key", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("generates one key and keeps it", async () => {
    const stored = stubLocalStorage();
    const { getAppKey, getOrCreateAppKey, appNpub } =
      await import("../src/services/storage/AppKey");
    expect(getAppKey()).toBeUndefined();
    const key = getOrCreateAppKey();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(getOrCreateAppKey()).toBe(key);
    expect(stored.get("storage-app-key")).toBe(key);
    expect(appNpub(key)).toMatch(/^npub1/);
  });

  it("imports an nsec or hex key and rejects anything else", async () => {
    stubLocalStorage();
    const { importAppKey, appNsec, regenerateAppKey, getAppKey } =
      await import("../src/services/storage/AppKey");
    const hex = "1".repeat(64);
    expect(importAppKey(hex)).toBe(hex);
    const nsec = appNsec(hex);
    expect(importAppKey(regenerateAppKey() && nsec)).toBe(hex);
    expect(importAppKey(`nostr:${nsec}`)).toBe(hex);
    expect(() => importAppKey("npub1nope")).toThrow("nsec");
    expect(getAppKey()).toBe(hex);
  });
});
