import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  JsonValue,
  KvBackend,
  KvNamespace,
} from "../src/services/storage/KvBackend";
import { KvLoader } from "../src/services/storage/KvLoader";
import { KvMap } from "../src/services/storage/KvMap";
import { mergeHistory } from "../src/services/storage/MergeHistory";
import { ReplicaKvBackend } from "../src/services/storage/ReplicaKvBackend";

/** A server held in memory, recording the calls made to it */
class Server implements KvBackend {
  readonly kind = "cvm";
  readonly data = new Map<string, Map<string, JsonValue>>();
  calls: string[] = [];
  offline = false;
  /** Runs while a write is on its way */
  onSet: (() => Promise<void>) | undefined;

  ns(name: string): Map<string, JsonValue> {
    let map = this.data.get(name);
    if (!map) this.data.set(name, (map = new Map()));
    return map;
  }

  private call(text: string): void {
    this.calls.push(text);
    if (this.offline) throw new Error("offline");
  }

  namespace(name: string): KvNamespace {
    const server = this;
    return {
      async *entries() {
        server.call(`scan ${name}`);
        yield* [...server.ns(name)];
      },
      async getMany(keys) {
        server.call(`get ${name} ${keys.join()}`);
        return keys.map((key) => server.ns(name).get(key));
      },
      async hasEntries() {
        return server.ns(name).size > 0;
      },
      async setMany(entries) {
        server.call(`set ${name} ${entries.map(([key]) => key).join()}`);
        await server.onSet?.();
        for (const [key, value] of entries) server.ns(name).set(key, value);
      },
      async deleteMany(keys) {
        server.call(`delete ${name} ${keys.join()}`);
        for (const key of keys) server.ns(name).delete(key);
      },
      async clear() {
        server.call(`clear ${name}`);
        server.ns(name).clear();
      },
    };
  }

  async close() {}
}

describe("ReplicaKvBackend", () => {
  let server: Server;
  const open: ReplicaKvBackend[] = [];

  /** The app started again: a new backend over the same IndexedDB */
  function start(delayMs = 60_000): ReplicaKvBackend {
    const replica = new ReplicaKvBackend({
      database: "replica-test",
      remote: async () => server,
      readThrough: ["pins"],
      delayMs,
      maxDelayMs: delayMs * 4,
    });
    open.push(replica);
    return replica;
  }

  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    server = new Server();
  });
  afterEach(async () => {
    await Promise.all(open.splice(0).map((replica) => replica.close()));
    vi.unstubAllGlobals();
  });

  it("reads its own writes and sends each key's latest value once", async () => {
    const replica = start();
    const ns = replica.namespace("a");
    for (let i = 0; i < 5; i++) await ns.setMany([["k", i]]);
    await ns.setMany([["gone", 1]]);
    await ns.deleteMany(["gone"]);
    expect(await ns.getMany(["k", "gone"])).toEqual([4, undefined]);
    expect(server.calls).toEqual([]);
    expect(replica.unsent()).toBe(2);

    await replica.sync();
    expect(server.calls).toEqual(["set a k", "delete a gone"]);
    expect(server.ns("a").get("k")).toBe(4);
    expect(replica.unsent()).toBe(0);
  });

  it("sends changes on its own after the delay", async () => {
    const replica = start(20);
    await replica.namespace("a").setMany([["k", 1]]);
    await vi.waitFor(() => expect(server.ns("a").get("k")).toBe(1));
  });

  it("sends nothing for values that didn't change", async () => {
    const replica = start();
    await replica.namespace("a").setMany([["k", { n: 1 }]]);
    await replica.sync();
    await replica.namespace("a").setMany([["k", { n: 1 }]]);
    expect(replica.unsent()).toBe(0);
  });

  it("keeps unsent changes across a restart while the server is down", async () => {
    server.offline = true;
    const first = start();
    await first.namespace("a").setMany([["k", 1]]);
    await expect(first.sync()).rejects.toThrow("offline");
    expect(first.lastError()).toBe("offline");
    await first.close();

    server.offline = false;
    const second = start();
    expect(await second.namespace("a").getMany(["k"])).toEqual([1]);
    await second.sync();
    expect(server.ns("a").get("k")).toBe(1);
    expect(second.lastError()).toBeUndefined();
  });

  it("still sends a key that changed while it was being sent", async () => {
    const replica = start();
    const ns = replica.namespace("a");
    await ns.setMany([["k", 1]]);
    server.onSet = async () => {
      server.onSet = undefined;
      await ns.setMany([["k", 2]]);
    };
    await replica.sync();
    expect(replica.unsent()).toBe(1);
    await replica.sync();
    expect(server.ns("a").get("k")).toBe(2);
    expect(replica.unsent()).toBe(0);
  });

  it("clears the server before sending later changes", async () => {
    server.ns("a").set("old", 1);
    const replica = start();
    const ns = replica.namespace("a");
    await ns.setMany([["dropped", 1]]);
    await ns.clear();
    await ns.setMany([["k", 1]]);
    await replica.sync();
    expect(server.calls).toEqual(["clear a", "set a k"]);
    expect([...server.ns("a").keys()]).toEqual(["k"]);
  });

  it("takes the server's values except over unsent ones", async () => {
    server.ns("a").set("mine", "theirs").set("other", "new");
    const replica = start();
    const ns = replica.namespace("a");
    await ns.setMany([["mine", "mine"]]);
    await replica.pullKeys([{ ns: "a", keys: ["mine", "other"] }]);
    expect(await ns.getMany(["mine", "other"])).toEqual(["mine", "new"]);

    server.ns("a").set("extra", 1).delete("other");
    await replica.pullAll(["a"]);
    expect(await ns.getMany(["mine", "other", "extra"])).toEqual([
      "mine",
      undefined,
      1,
    ]);
    expect(await replica.hasPulled(["a"], "full")).toBe(true);
    expect(await replica.hasPulled(["b"], "full")).toBe(false);
  });

  it("merges searches made before the server answered", async () => {
    server.ns("history").set("queries", ["there", "both"]);
    const replica = start();
    const map = new KvMap("history", async () => replica.namespace("history"));
    map.set("queries", ["here", "both"]);
    await replica.pullKeys(
      [{ ns: "history", keys: ["queries"], merge: mergeHistory }],
      () => map.flush(),
    );
    await replica.sync();
    expect(server.ns("history").get("queries")).toEqual([
      "here",
      "both",
      "there",
    ]);
  });

  it("carries large values both ways and reports refreshed keys", async () => {
    const there = new KvMap("sync", async () => server.namespace("sync"));
    there.setLarge("config", "x".repeat(20_000));
    await there.flush();

    const replica = start();
    const map = new KvMap("sync", async () => replica.namespace("sync"));
    const pull = () =>
      replica.pullKeys([{ ns: "sync", keys: ["config"], large: true }]);
    await pull();
    await map.loadKeys(["config"], true);
    expect(map.getLarge("config")).toBe("x".repeat(20_000));

    const refreshed: string[][] = [];
    map.onRefresh((keys) => refreshed.push(keys));
    await map.refreshKeys(["config"], true);
    expect(refreshed).toEqual([]);

    there.setLarge("config", "y".repeat(12_000));
    await there.flush();
    await pull();
    await map.refreshKeys(["config"], true);
    expect(refreshed).toEqual([["config"]]);
    expect(map.getLarge("config")).toBe("y".repeat(12_000));

    // The marker goes out last, so other devices never see it before its parts
    map.setLarge("config", "z".repeat(30_000));
    await map.flush();
    server.calls = [];
    await replica.sync();
    expect(server.calls[0]).toMatch(/^set sync config#0,.*,config$/);
  });

  it("asks the server only for pins it doesn't hold", async () => {
    server.ns("pins").set("p", "hash");
    const replica = start();
    const loader = () =>
      new KvLoader("pins", async () => replica.namespace("pins"), {
        batchDelayMs: 1,
      });
    expect(await loader().get("p")).toBe("hash");
    server.calls = [];
    expect(await loader().get("p")).toBe("hash");
    expect(server.calls).toEqual([]);

    // A pin held here is found while the server is down; an unknown one fails
    server.offline = true;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const offline = loader();
    const [held, unknown] = await Promise.allSettled([
      offline.get("p"),
      offline.get("q"),
    ]);
    expect(held).toMatchObject({ value: "hash" });
    expect(unknown.status).toBe("rejected");
    vi.restoreAllMocks();
  });

  it("doesn't bring back a pin removed here", async () => {
    server.ns("pins").set("p", "hash");
    const replica = start();
    await replica.namespace("pins").deleteMany(["p"]);
    expect(await replica.namespace("pins").getMany(["p"])).toEqual([undefined]);
  });
});

describe("storage with a remote server", () => {
  const settings = "backyard-explorer/settings";
  let server: Server;

  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("indexedDB", new IDBFactory());
    const stored = new Map([
      [
        "storage-backend",
        JSON.stringify({
          type: "cvm",
          pubkey: "a".repeat(64),
          relays: ["wss://relay.example/"],
          userPubkey: "b".repeat(64),
          token: "t",
          namespaces: {},
        }),
      ],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => stored.set(k, v),
      removeItem: (k: string) => stored.delete(k),
    });
    server = new Server();
    vi.doMock("../src/services/storage/CvmKvBackend", () => ({
      CvmKvBackend: {
        connect: async () => {
          if (server.offline) throw new Error("offline");
          return Object.assign(server, { session: { token: "t" } });
        },
      },
    }));
  });
  afterEach(() => {
    vi.doUnmock("../src/services/storage/CvmKvBackend");
    vi.unstubAllGlobals();
  });

  it("waits for the server only on the first start", async () => {
    server.offline = true;
    const load = () => import("../src/services/storage/StorageManager");
    await expect((await load()).initStorage()).rejects.toThrow("offline");

    server.offline = false;
    server.ns(settings).set("timeline-map", true);
    vi.resetModules();
    const first = await load();
    await first.initStorage();
    expect(first.storageMap("settings").get("timeline-map")).toBe(true);

    // The server is down: the copy is used
    server.offline = true;
    vi.resetModules();
    const second = await load();
    await second.initStorage();
    expect(second.storageMap("settings").get("timeline-map")).toBe(true);
    await vi.waitFor(() => expect(second.storageSyncError()).toBe("offline"));

    // Another device changed it: the app starts, then finds out
    server.offline = false;
    server.ns(settings).set("timeline-map", false);
    vi.resetModules();
    const third = await load();
    const refreshed = new Promise<string[]>((resolve) =>
      third.storageMap("settings").onRefresh(resolve),
    );
    await third.initStorage();
    expect(await refreshed).toEqual(["timeline-map"]);
    expect(third.storageMap("settings").get("timeline-map")).toBe(false);
  });
});
