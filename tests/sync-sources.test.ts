import {
  naddrEncode,
  neventEncode,
  noteEncode,
  npubEncode,
  nsecEncode,
} from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { describe, expect, it } from "vitest";
import {
  defaultSyncConfig,
  normalizeRelay,
  parseSyncConfig,
  parseSyncState,
  syncDestinations,
} from "../src/services/SyncConfig";
import {
  composeListLabel,
  describeListPointer,
  describeSource,
  encodeListPointer,
  findSource,
  followsAuthor,
  followsPointer,
  listPubkeys,
  listTitle,
  parseListPointer,
  parseSourceInput,
  profileName,
  shorten,
  sourceKey,
} from "../src/services/SyncPointers";
import {
  normalizeSyncPubkey,
  resolveSyncPubkey,
} from "../src/services/SyncPubkeys";
import type { SourceConfig } from "../src/services/SyncTypes";

const AUTHOR = "a".repeat(64);
const ALICE = "1".repeat(64);
const BOB = "2".repeat(64);
const EVENT_ID = "f".repeat(64);

function event(partial: Partial<NostrEvent>): NostrEvent {
  return {
    id: EVENT_ID,
    pubkey: AUTHOR,
    created_at: 0,
    kind: 30000,
    tags: [],
    content: "",
    sig: "",
    ...partial,
  } as NostrEvent;
}

describe("sync config", () => {
  it("default config is valid", () => {
    const config = parseSyncConfig(defaultSyncConfig());
    expect(config.kinds).toEqual({ include: null, exclude: [] });
    expect(config.autoSyncMinutes).toBe(null);
    expect(config.relayAuth).toBe(false);
  });

  it("accepts a CLI nostr-sync.json, ignoring its destination and file paths", () => {
    const { autoSyncMinutes: _a, relayAuth: _r, ...base } = defaultSyncConfig();
    const cli = {
      ...base,
      destination: "wss://elsewhere.example",
      stateFile: "nostr-sync.state.json",
      pinsFile: "media-pins.csv",
      sources: [{ type: "pubkey", pubkey: AUTHOR }],
    };
    const config = parseSyncConfig(cli);
    expect(config.sources).toEqual([{ type: "pubkey", pubkey: AUTHOR }]);
    expect(config.autoSyncMinutes).toBe(null);
    expect(config.relayAuth).toBe(false);
    expect("stateFile" in config).toBe(false);
    expect("destination" in config).toBe(false);
  });

  it("normalizes sources and rejects duplicate keys", () => {
    const config = defaultSyncConfig();
    config.sources = [{ type: "pubkey", pubkey: AUTHOR, label: " Alice " }];
    expect(parseSyncConfig(config).sources).toEqual([
      { type: "pubkey", pubkey: AUTHOR, label: "Alice" },
    ]);

    config.sources.push({ type: "pubkey", pubkey: AUTHOR });
    expect(() => parseSyncConfig(config)).toThrow("duplicate pubkey");
  });

  it("normalizes relay URLs after strict WebSocket validation", () => {
    const relay = (url: string) => normalizeRelay(url, "relay");
    expect(relay("wss://relay.example:443//archive/")).toBe(
      "wss://relay.example/archive",
    );
    expect(() => relay("ftp://relay.example")).toThrow(
      "must use ws:// or wss://",
    );
    expect(() => relay("not a url")).toThrow("is not a valid URL");
  });

  it("copies to every valid local relay, once each", () => {
    expect(
      syncDestinations([
        "ws://localhost:4869/",
        "ws://localhost:4869",
        "not a url",
        "wss://archive.example",
      ]),
    ).toEqual(["ws://localhost:4869", "wss://archive.example"]);
    expect(syncDestinations([])).toEqual([]);
  });

  it("infers a missing protocol and maps http to ws", () => {
    const relay = (url: string) => normalizeRelay(url, "relay");
    expect(relay("relay.ditto.pub")).toBe("wss://relay.ditto.pub");
    expect(relay("  RELAY.Example  ")).toBe("wss://relay.example");
    expect(relay("localhost:4869")).toBe("wss://localhost:4869");
    expect(relay("https://relay.example")).toBe("wss://relay.example");
    expect(relay("http://localhost:8080")).toBe("ws://localhost:8080");

    const config = defaultSyncConfig();
    config.extraRelays = [
      "relay.ditto.pub",
      "wss://relay.ditto.pub/",
      "purplepag.es",
    ];
    expect(parseSyncConfig(config).extraRelays).toEqual([
      "wss://relay.ditto.pub/",
      "wss://purplepag.es/",
    ]);
  });

  it("rejects overlapping kind policy and bad dashboard fields", () => {
    const config = defaultSyncConfig();
    config.kinds = { include: [0, 1], exclude: [1] };
    expect(() => parseSyncConfig(config)).toThrow("must not overlap");

    expect(() =>
      parseSyncConfig({ ...defaultSyncConfig(), autoSyncMinutes: 0 }),
    ).toThrow("autoSyncMinutes");
    expect(() =>
      parseSyncConfig({ ...defaultSyncConfig(), relayAuth: "yes" }),
    ).toThrow("relayAuth");
  });

  it("defaults sources to the pubkey type and rejects unknown types", () => {
    const config = defaultSyncConfig() as unknown as { sources: unknown[] };
    config.sources = [{ pubkey: AUTHOR }];
    expect(parseSyncConfig(config).sources).toEqual([
      { type: "pubkey", pubkey: AUTHOR },
    ]);

    config.sources = [{ type: "follows", pubkey: AUTHOR }];
    expect(() => parseSyncConfig(config)).toThrow(
      'sources[0].type must be "pubkey" or "list"',
    );
  });

  it("canonicalizes and deduplicates list sources", () => {
    const naddr = naddrEncode({
      kind: 30000,
      pubkey: AUTHOR,
      identifier: "devs",
    });
    const withHints = naddrEncode({
      kind: 30000,
      pubkey: AUTHOR,
      identifier: "devs",
      relays: ["wss://relay.example/"],
    });

    const config = defaultSyncConfig() as unknown as { sources: unknown[] };
    config.sources = [{ type: "list", pointer: naddr, label: " Devs " }];
    expect(parseSyncConfig(config).sources).toEqual([
      { type: "list", pointer: naddr, label: "Devs" },
    ]);

    config.sources = [
      { type: "list", pointer: naddr },
      { type: "list", pointer: withHints },
    ];
    expect(() => parseSyncConfig(config)).toThrow("duplicate list");

    config.sources = [{ type: "list", pointer: "npub1invalid" }];
    expect(() => parseSyncConfig(config)).toThrow(
      "must be a naddr, nevent, or note string",
    );
  });
});

describe("sync state", () => {
  it("accepts null and timestamp cursors", () => {
    expect(parseSyncState({ version: 1, cursors: { [AUTHOR]: null } })).toEqual(
      { version: 1, cursors: { [AUTHOR]: null } },
    );
    expect(
      parseSyncState({ version: 1, cursors: { [AUTHOR]: 1_700_000_000 } })
        .cursors[AUTHOR],
    ).toBe(1_700_000_000);
  });

  it("rejects noncanonical keys and invalid cursors", () => {
    expect(() =>
      parseSyncState({ version: 1, cursors: { invalid: null } }),
    ).toThrow("canonical hex");
    expect(() =>
      parseSyncState({ version: 1, cursors: { [AUTHOR.toUpperCase()]: null } }),
    ).toThrow("canonical hex");
    expect(() =>
      parseSyncState({ version: 1, cursors: { [AUTHOR]: -1 } }),
    ).toThrow("non-negative integer");
  });
});

describe("sync pubkeys", () => {
  it("accepts only hex and npub public keys", () => {
    expect(normalizeSyncPubkey(AUTHOR.toUpperCase())).toBe(AUTHOR);
    expect(normalizeSyncPubkey(npubEncode(AUTHOR))).toBe(AUTHOR);
    expect(normalizeSyncPubkey(nsecEncode(new Uint8Array(32).fill(1)))).toBe(
      null,
    );
    expect(normalizeSyncPubkey("invalid")).toBe(null);
  });

  it("resolves named and root NIP-05 identifiers", async () => {
    const requests: string[] = [];
    const fetcher = (input: string | URL, init?: RequestInit) => {
      requests.push(new URL(input).href);
      expect(init?.redirect).toBe("manual");
      const name = new URL(input).searchParams.get("name")!;
      return Promise.resolve(Response.json({ names: { [name]: BOB } }));
    };

    expect(await resolveSyncPubkey("alice@example.com", fetcher)).toBe(BOB);
    expect(await resolveSyncPubkey("_@example.com", fetcher)).toBe(BOB);
    expect(await resolveSyncPubkey("@example.com", fetcher)).toBe(BOB);
    expect(await resolveSyncPubkey("example.com", fetcher)).toBe(BOB);
    expect(requests).toEqual([
      "https://example.com/.well-known/nostr.json?name=alice",
      "https://example.com/.well-known/nostr.json?name=_",
      "https://example.com/.well-known/nostr.json?name=_",
      "https://example.com/.well-known/nostr.json?name=_",
    ]);
  });

  it("rejects invalid NIP-05 responses and identifiers", async () => {
    expect(await resolveSyncPubkey("Alice@example.com")).toBe(null);
    expect(await resolveSyncPubkey("not-an-identifier")).toBe(null);
    await expect(
      resolveSyncPubkey("alice@example.com", () =>
        Promise.resolve(Response.json({ names: {} })),
      ),
    ).rejects.toThrow("did not resolve to a valid public key");
    await expect(
      resolveSyncPubkey("alice@example.com", () =>
        Promise.resolve(Response.json({ names: { alice: "A".repeat(64) } })),
      ),
    ).rejects.toThrow("did not resolve to a valid public key");
  });
});

describe("sync pointers", () => {
  it("parseListPointer accepts naddr, nevent, and note but not npub", () => {
    const naddr = naddrEncode({
      kind: 30000,
      pubkey: AUTHOR,
      identifier: "devs",
    });
    expect(parseListPointer(naddr)).toMatchObject({
      kind: 30000,
      pubkey: AUTHOR,
      identifier: "devs",
    });
    expect(parseListPointer(noteEncode(EVENT_ID))).toEqual({ id: EVENT_ID });
    expect(parseListPointer(neventEncode({ id: EVENT_ID }))).toMatchObject({
      id: EVENT_ID,
    });
    expect(parseListPointer(npubEncode(AUTHOR))).toBe(null);
    expect(parseListPointer("nonsense")).toBe(null);
  });

  it("sourceKey identifies a list by address regardless of relay hints", () => {
    const bare = naddrEncode({
      kind: 30000,
      pubkey: AUTHOR,
      identifier: "devs",
    });
    const hinted = naddrEncode({
      kind: 30000,
      pubkey: AUTHOR,
      identifier: "devs",
      relays: ["wss://relay.example/"],
    });

    expect(sourceKey({ type: "list", pointer: bare })).toBe(
      sourceKey({ type: "list", pointer: hinted }),
    );
    expect(sourceKey({ type: "list", pointer: bare })).toBe(
      `list:30000:${AUTHOR}:devs`,
    );
    expect(sourceKey({ type: "pubkey", pubkey: ALICE })).toBe(
      `pubkey:${ALICE}`,
    );
    expect(sourceKey({ type: "list", pointer: noteEncode(EVENT_ID) })).toBe(
      sourceKey({ type: "list", pointer: encodeListPointer({ id: EVENT_ID }) }),
    );
  });

  it("listPubkeys collects and deduplicates p tags", () => {
    const list = event({
      tags: [
        ["p", ALICE],
        ["p", BOB, "wss://relay.example"],
        ["p", ALICE],
        ["p", npubEncode(BOB)],
        ["p", "not-a-key"],
        ["e", EVENT_ID],
      ],
    });
    expect(listPubkeys(list)).toEqual([ALICE, BOB]);
    expect(listPubkeys(event({ tags: [] }))).toEqual([]);
  });

  it("listTitle prefers the title tag and falls back to the d tag", () => {
    expect(
      listTitle(
        event({
          tags: [
            ["d", "devs"],
            ["title", "My Devs"],
          ],
        }),
      ),
    ).toBe("My Devs");
    expect(listTitle(event({ tags: [["d", "devs"]] }))).toBe("devs");
    expect(
      listTitle(
        event({
          tags: [
            ["d", "devs"],
            ["title", "  "],
          ],
        }),
      ),
    ).toBe("devs");
    expect(listTitle(event({ tags: [] }))).toBe(undefined);
    expect(listTitle(event({ kind: 3, tags: [["p", ALICE]] }))).toBe("follows");
  });

  it("profileName reads name or display name from a kind 0 event", () => {
    const profile = (content: unknown) =>
      event({ kind: 0, content: JSON.stringify(content) });
    expect(profileName(profile({ name: "alice" }))).toBe("alice");
    expect(profileName(profile({ display_name: "Alice B" }))).toBe("Alice B");
    expect(profileName(profile({ name: "", display_name: "Alice B" }))).toBe(
      "Alice B",
    );
    expect(profileName(profile({}))).toBe(undefined);
    expect(profileName(undefined)).toBe(undefined);
  });

  it("parseSourceInput detects pubkeys and lists", async () => {
    expect(await parseSourceInput(` ${npubEncode(ALICE)} `)).toEqual({
      type: "pubkey",
      pubkey: ALICE,
    });
    expect(await parseSourceInput(ALICE)).toEqual({
      type: "pubkey",
      pubkey: ALICE,
    });
    const naddr = naddrEncode({
      kind: 30000,
      pubkey: AUTHOR,
      identifier: "devs",
    });
    expect(await parseSourceInput(naddr)).toEqual({
      type: "list",
      pointer: naddr,
    });
    expect(await parseSourceInput("definitely not a source")).toBe(null);
  });

  it("findSource matches exact sources and unique prefixes", async () => {
    const naddr = naddrEncode({
      kind: 30000,
      pubkey: AUTHOR,
      identifier: "devs",
    });
    const sources: SourceConfig[] = [
      { type: "pubkey", pubkey: ALICE },
      { type: "pubkey", pubkey: BOB },
      { type: "list", pointer: naddr },
    ];

    expect(findSource(sources, ALICE, await parseSourceInput(ALICE))).toBe(0);
    expect(
      findSource(
        sources,
        npubEncode(BOB),
        await parseSourceInput(npubEncode(BOB)),
      ),
    ).toBe(1);
    expect(findSource(sources, naddr, await parseSourceInput(naddr))).toBe(2);
    expect(findSource(sources, npubEncode(ALICE).slice(0, 12), null)).toBe(0);
    expect(findSource(sources, naddr.slice(0, 12), null)).toBe(2);
    expect(findSource(sources, "npub1nomatch", null)).toBe(-1);
    expect(() => findSource(sources, "npub1", null)).toThrow(
      "matches 2 sources",
    );
  });

  it("describeSource and shorten produce display output", () => {
    expect(describeSource({ type: "pubkey", pubkey: ALICE })).toBe(ALICE);
    expect(shorten("short", 28)).toBe("short");
    expect(shorten("x".repeat(40), 10)).toBe(`${"x".repeat(9)}…`);
  });

  it("points at follow lists by kind and author alone", () => {
    const pointer = followsPointer(ALICE);
    expect(pointer).toEqual({
      kind: 3,
      pubkey: ALICE,
      identifier: "",
      relays: [],
    });

    const source: SourceConfig = {
      type: "list",
      pointer: encodeListPointer(pointer),
    };
    expect(parseListPointer(source.pointer)).toMatchObject({
      kind: 3,
      pubkey: ALICE,
      identifier: "",
    });
    expect(followsAuthor(source)).toBe(ALICE);
    expect(sourceKey(source)).toBe(`list:3:${ALICE}:`);
    expect(
      followsAuthor({
        type: "list",
        pointer: encodeListPointer(followsPointer(BOB)),
      }),
    ).toBe(BOB);
  });

  it("followsAuthor ignores sources that are not follow lists", () => {
    const set = naddrEncode({
      kind: 30000,
      pubkey: AUTHOR,
      identifier: "devs",
    });
    expect(followsAuthor({ type: "list", pointer: set })).toBe(null);
    expect(followsAuthor({ type: "list", pointer: noteEncode(EVENT_ID) })).toBe(
      null,
    );
    expect(followsAuthor({ type: "pubkey", pubkey: ALICE })).toBe(null);
  });

  it("describeListPointer breaks a pointer into columns", () => {
    expect(
      describeListPointer({
        kind: 30000,
        pubkey: AUTHOR,
        identifier: "devs",
        relays: [],
      }),
    ).toEqual({
      kind: "30000",
      author: npubEncode(AUTHOR),
      identifier: "devs",
    });
    expect(describeListPointer(followsPointer(AUTHOR))).toEqual({
      kind: "3",
      author: npubEncode(AUTHOR),
      identifier: "follows",
    });
    expect(describeListPointer({ id: EVENT_ID })).toEqual({
      kind: "event",
      author: "",
      identifier: EVENT_ID,
    });
  });

  it("composeListLabel joins whichever parts are known", () => {
    expect(composeListLabel("alice", "Devs")).toBe("alice / Devs");
    expect(composeListLabel("alice", undefined)).toBe("alice");
    expect(composeListLabel(undefined, "Devs")).toBe("Devs");
    expect(composeListLabel(undefined, undefined)).toBe(undefined);
  });
});
