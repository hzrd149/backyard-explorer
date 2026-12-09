import { naddrEncode } from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import { matchFilters } from "applesauce-core/helpers/filter";
import { from, throwError } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/SyncNostr", async (original) => ({
  ...(await original<typeof import("../src/services/SyncNostr")>()),
  loadSyncOutboxes: async (pubkeys: string[]) =>
    new Map(pubkeys.map((p) => [p, ["wss://outbox.example/"]])),
}));

const { pool } = await import("../src/services/Nostr");
const { defaultSyncConfig } = await import("../src/services/SyncConfig");
const { listFilter, newestList, resolveList, loadLocalLists } =
  await import("../src/services/SyncLists");
const { resolveTargets } = await import("../src/services/SyncSources");
const { parseListPointer } = await import("../src/services/SyncPointers");

const AUTHOR = "a".repeat(64);
const ALICE = "1".repeat(64);
const BOB = "2".repeat(64);
const LOCAL = "ws://localhost:4869/";

function list(created_at: number, members: string[], kind = 3): NostrEvent {
  return {
    id: `${kind}${created_at}`.padStart(64, "0"),
    pubkey: AUTHOR,
    created_at,
    kind,
    tags: [
      ...(kind === 30000 ? [["d", "friends"]] : []),
      ...members.map((p) => ["p", p]),
    ],
    content: "",
    sig: "",
  };
}

/** Fake relays: what each holds, and what was published to each */
let relays: Record<string, NostrEvent[]>;
let offline: Set<string>;
let published: Record<string, NostrEvent[]>;

beforeEach(() => {
  relays = {};
  offline = new Set();
  published = {};
  vi.spyOn(pool, "relay").mockImplementation(
    (url: string) =>
      ({
        request: (filters: Filter[]) =>
          offline.has(url)
            ? throwError(() => new Error("offline"))
            : from((relays[url] ?? []).filter((e) => matchFilters(filters, e))),
        publish: async (event: NostrEvent) => {
          (published[url] ??= []).push(event);
          (relays[url] ??= []).push(event);
          return { ok: true, from: url, message: "" };
        },
      }) as never,
  );
});
afterEach(() => vi.restoreAllMocks());

const config = () => ({
  ...defaultSyncConfig(),
  extraRelays: [],
  destinations: [LOCAL],
});
const followsPointer = { kind: 3, pubkey: AUTHOR, identifier: "" };
const source = {
  type: "list" as const,
  pointer: naddrEncode(followsPointer),
};

describe("sync lists", () => {
  it("matches kind 3 without a d tag and addressable lists by it", () => {
    expect(listFilter(followsPointer)).toEqual({
      kinds: [3],
      authors: [AUTHOR],
    });
    expect(
      listFilter({ kind: 30000, pubkey: AUTHOR, identifier: "friends" }),
    ).toEqual({ kinds: [30000], authors: [AUTHOR], "#d": ["friends"] });
    expect(
      newestList(followsPointer, [list(1, []), list(5, []), list(3, [])])
        ?.created_at,
    ).toBe(5);
  });

  it("stores the network's newer copy on the local relays", async () => {
    relays[LOCAL] = [list(1, [ALICE])];
    relays["wss://outbox.example/"] = [list(2, [ALICE, BOB])];
    const local = (await loadLocalLists(config(), [source])).get(
      `3:${AUTHOR}:`,
    );
    expect(local?.created_at).toBe(1);
    const resolved = await resolveList(config(), followsPointer, local);
    expect(resolved).toMatchObject({ from: "network" });
    expect(resolved.event?.created_at).toBe(2);
    expect(published[LOCAL]?.map((e) => e.created_at)).toEqual([2]);
  });

  it("falls back to the local copy when the network has none", async () => {
    relays[LOCAL] = [list(4, [ALICE])];
    offline.add("wss://outbox.example/");
    const pubkeys: (string[] | undefined)[] = [];
    const targets = await resolveTargets(
      { ...config(), sources: [source] },
      () => {},
      [source],
      (_, members) => pubkeys.push(members),
    );
    expect(targets.map((t) => t.pubkey)).toEqual([ALICE]);
    expect(pubkeys).toEqual([[ALICE]]);
    expect(published[LOCAL]).toBeUndefined();
  });

  it("keeps the local copy when it's as new as the network's", async () => {
    relays[LOCAL] = [list(4, [ALICE])];
    relays["wss://outbox.example/"] = [list(3, [BOB])];
    const pointer = parseListPointer(source.pointer)!;
    const resolved = await resolveList(config(), pointer, relays[LOCAL][0]);
    expect(resolved.event?.created_at).toBe(4);
    expect(resolved.from).toBe("local");
  });

  it("reports a list neither has as unloaded", async () => {
    const pubkeys: (string[] | undefined)[] = [];
    const logs: string[] = [];
    await resolveTargets(
      { ...config(), sources: [source] },
      (m) => logs.push(m),
      [source],
      (_, members) => pubkeys.push(members),
    );
    expect(pubkeys).toEqual([undefined]);
    expect(logs[0]).toContain("not found");
  });
});
