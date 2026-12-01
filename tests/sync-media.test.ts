import { createHash } from "node:crypto";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { describe, expect, it } from "vitest";
import { normalizePinUrl } from "../src/services/BlobPins";
import {
  extractBlossomReferences,
  extractMediaUrls,
  type PinBook,
  SyncMediaCache,
} from "../src/services/SyncMediaCache";

const CACHE = "http://localhost:24242";
const AUTHOR = "2".repeat(64);
const sha256Hex = (text: string) =>
  createHash("sha256").update(text).digest("hex");

function event(overrides: Partial<NostrEvent> = {}): NostrEvent {
  return {
    id: "1".repeat(64),
    pubkey: AUTHOR,
    kind: 1,
    created_at: 100,
    content: "",
    tags: [],
    sig: "3".repeat(128),
    ...overrides,
  };
}

/** Pins in a Map, keyed like the app's: by normalized URL */
function memoryPins(): PinBook & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (url) => map.get(normalizePinUrl(url) ?? url),
    set: (url, hash) => void map.set(normalizePinUrl(url) ?? url, hash),
  };
}

interface Sent {
  method: string;
  url: URL;
}

/** GETs serve `bodies` by URL; `blocked` URLs fail like CORS; PUTs succeed */
function fakeNetwork(
  bodies: Record<string, { body: string; type?: string; status?: number }>,
  requests: Sent[],
  blocked: string[] = [],
) {
  return (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    requests.push({ method, url });
    if (method === "PUT")
      return Promise.resolve(new Response(null, { status: 201 }));
    if (blocked.includes(url.toString()))
      return Promise.reject(new TypeError("Failed to fetch"));
    const entry = bodies[url.toString()];
    if (!entry)
      return Promise.resolve(new Response("not found", { status: 404 }));
    return Promise.resolve(
      new Response(entry.body, {
        status: entry.status ?? 200,
        headers: { "content-type": entry.type ?? "image/jpeg" },
      }),
    );
  };
}

describe("extractBlossomReferences", () => {
  it("finds BUD-10 URIs and hashed content URLs", () => {
    const blossomHash = "a".repeat(64);
    const urlHash = "b".repeat(64);
    const references = extractBlossomReferences(
      event({
        content:
          `blossom:${blossomHash}.jpg?xs=https%3A%2F%2Fmedia.example&as=${"4".repeat(64)} ` +
          `https://cdn.example/files/${urlHash}.mp4 https://example.com/no-hash.jpg`,
      }),
    );

    expect(references).toEqual([
      {
        sha256: blossomHash,
        urls: [],
        servers: ["https://media.example"],
        authors: ["4".repeat(64), AUTHOR],
      },
      {
        sha256: urlHash,
        urls: [`https://cdn.example/files/${urlHash}.mp4`],
        servers: [],
        authors: [AUTHOR],
      },
    ]);
  });

  it("handles NIP-94 metadata and auxiliary hashes", () => {
    const fileHash = "a".repeat(64);
    const thumbHash = "b".repeat(64);
    const references = extractBlossomReferences(
      event({
        kind: 1063,
        tags: [
          ["url", "https://files.example/photo.jpg"],
          ["fallback", "https://backup.example/photo.jpg"],
          ["m", "image/jpeg"],
          ["x", fileHash],
          ["thumb", "https://files.example/thumb.jpg", thumbHash],
        ],
      }),
    );

    expect(references).toEqual([
      {
        sha256: thumbHash,
        urls: ["https://files.example/thumb.jpg"],
        servers: [],
        authors: [AUTHOR],
      },
      {
        sha256: fileHash,
        urls: [
          "https://files.example/photo.jpg",
          "https://backup.example/photo.jpg",
        ],
        servers: [],
        authors: [AUTHOR],
      },
    ]);
  });

  it("pairs picture post hashes with imeta attachments", () => {
    const hash = "c".repeat(64);
    expect(
      extractBlossomReferences(
        event({
          kind: 20,
          tags: [
            [
              "imeta",
              "url https://images.example/picture.jpg",
              "fallback https://backup.example/picture.jpg",
            ],
            ["x", hash],
          ],
        }),
      ),
    ).toEqual([
      {
        sha256: hash,
        urls: [
          "https://images.example/picture.jpg",
          "https://backup.example/picture.jpg",
        ],
        servers: [],
        authors: [AUTHOR],
      },
    ]);
  });
});

describe("extractMediaUrls", () => {
  it("includes unhashed metadata URLs and media links but not other links", () => {
    expect(
      extractMediaUrls(
        event({
          content: "https://example.com/page https://example.com/clip.mp4#t=3",
          tags: [
            [
              "imeta",
              "url https://images.example/picture",
              "fallback https://backup.example/picture",
            ],
          ],
        }),
      ),
    ).toEqual([
      "https://example.com/clip.mp4",
      "https://images.example/picture",
      "https://backup.example/picture",
    ]);
  });
});

describe("SyncMediaCache", () => {
  it("pins every media URL on first use and caches it by the served hash", async () => {
    const declared = "a".repeat(64);
    const served = {
      matching: "matching bytes",
      mismatched: "transcoded bytes",
      unhashed: "unhashed bytes",
    };
    const bodies = {
      [`https://cdn.example/${sha256Hex(served.matching)}.jpg`]: {
        body: served.matching,
      },
      [`https://cdn.example/${declared}.jpg`]: { body: served.mismatched },
      "https://example.com/cat.jpg": { body: served.unhashed },
    };
    const requests: Sent[] = [];
    const pins = memoryPins();
    const cache = new SyncMediaCache(CACHE, {
      fetch: fakeNetwork(bodies, requests),
      pins,
    });

    cache.enqueue(event({ content: Object.keys(bodies).join(" ") }));
    expect(await cache.drain()).toEqual({
      cached: 3,
      failed: 0,
      pinned: 3,
      unverifiable: 0,
    });

    for (const [url, { body }] of Object.entries(bodies)) {
      const hash = sha256Hex(body);
      expect(pins.get(url)).toBe(hash);
      const put = requests.find(
        (r) => r.method === "PUT" && r.url.pathname === `/${hash}`,
      );
      expect(put?.url.searchParams.getAll("url")).toEqual([url]);
    }
    expect(requests.some((r) => r.url.pathname === `/${declared}`)).toBe(false);
  });

  it("uses an existing pin instead of downloading", async () => {
    const url = "https://example.com/cat.jpg";
    const pinned = "e".repeat(64);
    const requests: Sent[] = [];
    const pins = memoryPins();
    pins.set(url, pinned);
    const cache = new SyncMediaCache(CACHE, {
      fetch: fakeNetwork({ [url]: { body: "changed bytes" } }, requests),
      pins,
    });

    cache.enqueueUrl(`${url}#fragment`);
    expect(await cache.drain()).toMatchObject({ cached: 1, pinned: 0 });
    expect(requests.map((r) => r.method)).toEqual(["PUT"]);
    expect(requests[0].url.pathname).toBe(`/${pinned}`);
    expect(pins.get(url)).toBe(pinned);
  });

  it("does not pin failed downloads or HTML error pages", async () => {
    const requests: Sent[] = [];
    const pins = memoryPins();
    const errors: string[] = [];
    const cache = new SyncMediaCache(CACHE, {
      fetch: fakeNetwork(
        {
          "https://example.com/error.jpg": {
            body: "<html>",
            type: "text/html; charset=utf-8",
          },
          "https://example.com/gone.jpg": { body: "gone", status: 410 },
        },
        requests,
      ),
      pins,
      log: (message) => errors.push(message),
    });

    cache.enqueueUrl("https://example.com/error.jpg");
    cache.enqueueUrl("https://example.com/gone.jpg");
    cache.enqueueUrl("https://example.com/missing.jpg");
    expect(await cache.drain()).toEqual({
      cached: 0,
      failed: 3,
      pinned: 0,
      unverifiable: 0,
    });
    expect(pins.map.size).toBe(0);
    expect(requests.some((r) => r.method === "PUT")).toBe(false);
    expect(errors).toHaveLength(3);
  });

  it("caches unreadable hashed URLs by their hash, without pinning", async () => {
    const hash = "d".repeat(64);
    const hashed = `https://cdn.example/${hash}.jpg`;
    const plain = "https://example.com/cat.jpg";
    const requests: Sent[] = [];
    const pins = memoryPins();
    const cache = new SyncMediaCache(CACHE, {
      fetch: fakeNetwork({}, requests, [hashed, plain]),
      pins,
    });

    cache.enqueueUrl(hashed);
    cache.enqueueUrl(plain);
    expect(await cache.drain()).toEqual({
      cached: 1,
      failed: 0,
      pinned: 0,
      unverifiable: 1,
    });
    expect(pins.map.size).toBe(0);
    const put = requests.find((r) => r.method === "PUT");
    expect(put?.url.pathname).toBe(`/${hash}`);
    expect(put?.url.searchParams.getAll("url")).toEqual([hashed]);
  });

  it("only caches hashed URLs when first-use pinning is off", async () => {
    const hash = "d".repeat(64);
    const requests: Sent[] = [];
    const cache = new SyncMediaCache(CACHE, {
      fetch: fakeNetwork({}, requests),
      pins: memoryPins(),
      pinUnhashed: false,
    });

    cache.enqueueUrl(`https://cdn.example/${hash}.jpg`);
    cache.enqueueUrl("https://example.com/cat.jpg");
    expect(await cache.drain()).toMatchObject({ cached: 1, pinned: 0 });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      `PUT /${hash}`,
    ]);
  });

  it("sends server and author hints for hash-only references", async () => {
    const requests: Sent[] = [];
    const cache = new SyncMediaCache(CACHE, {
      fetch: fakeNetwork({}, requests),
      pins: memoryPins(),
    });
    const hash = "b".repeat(64);

    cache.enqueueReference({
      sha256: hash,
      urls: [],
      servers: ["https://media.example"],
      authors: [AUTHOR],
    });

    expect(await cache.drain()).toMatchObject({ cached: 1, failed: 0 });
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("PUT");
    expect(requests[0].url.pathname).toBe(`/${hash}`);
    expect(requests[0].url.searchParams.getAll("xs")).toEqual([
      "https://media.example",
    ]);
    expect(requests[0].url.searchParams.getAll("as")).toEqual([AUTHOR]);
  });

  it("retries a failed in-flight hash when new hints arrive", async () => {
    let releaseFirst!: () => void;
    const firstRequest = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const requests: URL[] = [];
    const cache = new SyncMediaCache(CACHE, {
      fetch: async (input) => {
        requests.push(new URL(input));
        if (requests.length === 1) {
          await firstRequest;
          return new Response("missing", { status: 502 });
        }
        return new Response(null, { status: 200 });
      },
      concurrency: 1,
      pins: memoryPins(),
    });
    const hash = "d".repeat(64);

    cache.enqueueReference({
      sha256: hash,
      urls: [],
      servers: ["first.example"],
      authors: [],
    });
    cache.enqueueReference({
      sha256: hash,
      urls: [],
      servers: ["second.example"],
      authors: [],
    });
    releaseFirst();

    expect(await cache.drain()).toMatchObject({ cached: 1, failed: 1 });
    expect(requests).toHaveLength(2);
    expect(requests[1].searchParams.getAll("xs")).toEqual(["second.example"]);
  });
});
