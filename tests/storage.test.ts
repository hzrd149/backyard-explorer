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

  ns(name: string): Map<string, JsonValue> {
    let map = this.data.get(name);
    if (!map) this.data.set(name, (map = new Map()));
    return map;
  }

  namespace(name: string): KvNamespace {
    const backend = this;
    return {
      async *entries() {
        yield* backend.ns(name).entries();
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

    const { initStorage, storageMap } =
      await import("../src/services/storage/StorageManager");
    await initStorage();
    expect(storageMap("pins").entries()).toEqual([[urlHash, HASH]]);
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
    expect(storageMap("sync").getLarge("members:list-a")).toEqual({
      source: "list-a",
      pubkeys: [PUBKEY],
    });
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
