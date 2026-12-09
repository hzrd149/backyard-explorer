import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes } from "@noble/hashes/utils.js";

/**
 * BUD-14 blob inventory filters: a Blossom server publishes a Bloom filter of
 * the blobs it stores at `GET /inventory`, so the app can check many hashes
 * locally instead of sending a HEAD request for each one.
 *
 * A negative answer means the blob was absent when the snapshot was taken; a
 * positive one means it probably was present (about 1% false positives).
 * Neither says anything about blobs added or removed since, so what the app
 * learns about single blobs (a HEAD answer, a proxied load, an upload) is kept
 * in a small LRU of recent hits and misses that is checked before the filter.
 *
 * https://github.com/hzrd149/blossom/pull/120
 */

const MAGIC = [0x42, 0x4c, 0x4d, 0x46]; // "BLMF"
const HEADER_SIZE = 32;
const PREFIX = new TextEncoder().encode("blossom/inventory/v1\0");
/** Largest inventory downloaded: 64 MiB covers about 50 million blobs at 1% */
export const MAX_INVENTORY_BYTES = 64 * 1024 * 1024;
/** Lower bound on how long a filter is reused, whatever max-age the server sends */
const MIN_REUSE_MS = 30_000;
/** Upper bound, so a long max-age doesn't hide new blobs for too long */
const MAX_REUSE_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 30_000;
/** Recent hits and misses remembered per server */
const RECENT_LIMIT = 4096;
/**
 * Misses go stale quickly: loading a blob through the cache fetches it
 * upstream. Hits only expire when a newer snapshot supersedes them.
 */
const MISS_TTL_MS = 5 * 60_000;
/** Allowance for the server's clock when comparing with a snapshot cutoff */
const CLOCK_SKEW_MS = 5 * 60_000;

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface InventoryFilter {
  /** Snapshot cutoff, Unix seconds */
  snapshotAt: number;
  /** Number of hashes the server inserted */
  count: number;
  /** False when the blob was absent from the snapshot; true when it may have been present */
  has(sha256Hex: string): boolean;
}

/** Thrown for a representation that breaks the BUD-14 binary format */
export class InventoryFormatError extends Error {}

/** Decode a version 1 inventory representation, rejecting anything malformed */
export function parseInventory(bytes: Uint8Array): InventoryFilter {
  if (bytes.length < HEADER_SIZE)
    throw new InventoryFormatError("inventory is truncated");
  if (MAGIC.some((byte, i) => bytes[i] !== byte))
    throw new InventoryFormatError("not an inventory filter");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[4];
  const algorithm = bytes[5];
  const k = bytes[6];
  if (version !== 1)
    throw new InventoryFormatError(`unsupported version ${version}`);
  if (algorithm !== 1)
    throw new InventoryFormatError(`unsupported algorithm ${algorithm}`);
  if (k < 1 || k > 32) throw new InventoryFormatError(`invalid k ${k}`);
  if (bytes[7] !== 0) throw new InventoryFormatError("reserved byte is set");

  const snapshotAt = view.getBigUint64(8, true);
  const n = view.getBigUint64(16, true);
  const mBig = view.getBigUint64(24, true);
  if (mBig === 0n || mBig % 8n !== 0n)
    throw new InventoryFormatError(
      "bitmap size isn't a positive multiple of 8",
    );
  if (BigInt(HEADER_SIZE) + mBig / 8n !== BigInt(bytes.length))
    throw new InventoryFormatError("inventory length doesn't match its header");

  // The length check bounds m by the body size, so it is safe as a Number
  const m = Number(mBig);
  const bitmap = bytes.subarray(HEADER_SIZE);

  return {
    snapshotAt: Number(snapshotAt),
    count: Number(n),
    has(hex) {
      const digest = sha256
        .create()
        .update(PREFIX)
        .update(hexToBytes(hex.toLowerCase()))
        .digest();
      const words = new DataView(digest.buffer, digest.byteOffset, 16);
      const h1 = words.getBigUint64(0, true);
      const h2 = words.getBigUint64(8, true) | 1n;
      // m fits in the bitmap's bit count, so these stay exact as Numbers
      let position = Number(h1 % mBig);
      const step = Number(h2 % mBig);
      for (let i = 0; i < k; i++) {
        if ((bitmap[position >> 3] & (1 << (position & 7))) === 0) return false;
        position = (position + step) % m;
      }
      return true;
    },
  };
}

/** Read a response body, refusing to hold more than `limit` bytes */
async function readLimited(
  response: Response,
  limit: number,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("Content-Length"));
  if (declared > limit) {
    await response.body?.cancel();
    throw new Error(`inventory is larger than ${limit} bytes`);
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error(`inventory is larger than ${limit} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** How long a response says it may be reused, clamped to the app's bounds */
function reuseMs(response: Response): number {
  const match = /max-age=(\d+)/i.exec(
    response.headers.get("Cache-Control") ?? "",
  );
  const ms = match ? Number(match[1]) * 1000 : 0;
  return Math.min(MAX_REUSE_MS, Math.max(MIN_REUSE_MS, ms));
}

export interface BlobInventoryOptions {
  fetch?: Fetch;
  maxBytes?: number;
  now?: () => number;
  /** How many recent hits and misses to remember */
  recentLimit?: number;
}

/** What is known about a blob, and whether a recent observation or the filter said so */
export interface BlobLookup {
  present: boolean;
  /** "recent" for an observed hit or miss; "filter" for the snapshot's answer */
  source: "recent" | "filter";
}

interface Observation {
  present: boolean;
  at: number;
}

/**
 * A Blossom server's inventory filter, downloaded on demand and revalidated
 * with its ETag once the server's max-age passes. Servers without BUD-14, and
 * failed downloads, leave it unavailable: callers fall back to asking the
 * server, never treating that as an empty inventory.
 */
export class BlobInventory {
  readonly base: string;
  readonly #fetch: Fetch;
  readonly #maxBytes: number;
  readonly #now: () => number;
  #filter: InventoryFilter | undefined;
  #etag: string | undefined;
  #expires = 0;
  #pending: Promise<InventoryFilter | undefined> | undefined;
  /** Recent hits and misses, least recently used first */
  readonly #recent = new Map<string, Observation>();
  readonly #recentLimit: number;

  constructor(base: string, options: BlobInventoryOptions = {}) {
    this.base = base;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#maxBytes = options.maxBytes ?? MAX_INVENTORY_BYTES;
    this.#now = options.now ?? Date.now;
    this.#recentLimit = options.recentLimit ?? RECENT_LIMIT;
  }

  /** The current filter, refreshing it first when it is due */
  load(): Promise<InventoryFilter | undefined> {
    if (this.#now() < this.#expires) return Promise.resolve(this.#filter);
    this.#pending ??= this.#refresh().finally(() => {
      this.#pending = undefined;
    });
    return this.#pending;
  }

  /** The filter already loaded, without fetching */
  get filter(): InventoryFilter | undefined {
    return this.#filter;
  }

  /**
   * What is known about a blob: a recent hit or miss first, then the filter.
   * Undefined when neither knows, e.g. the server has no inventory.
   */
  lookup(sha256Hex: string): BlobLookup | undefined {
    const hash = sha256Hex.toLowerCase();
    const seen = this.#recent.get(hash);
    if (seen) {
      if (!seen.present && this.#now() - seen.at > MISS_TTL_MS) {
        this.#recent.delete(hash);
      } else {
        // Move to the most recently used end
        this.#recent.delete(hash);
        this.#recent.set(hash, seen);
        return { present: seen.present, source: "recent" };
      }
    }
    const present = this.#filter?.has(hash);
    return present === undefined ? undefined : { present, source: "filter" };
  }

  /** Whether the cache (probably) has a blob; undefined when unknown */
  has(sha256Hex: string): boolean | undefined {
    return this.lookup(sha256Hex)?.present;
  }

  /** Load the filter if it is due, then look up a hash */
  async check(sha256Hex: string): Promise<BlobLookup | undefined> {
    await this.load();
    return this.lookup(sha256Hex);
  }

  /** Remember whether the cache had a blob, as just observed */
  record(sha256Hex: string, present: boolean): void {
    const hash = sha256Hex.toLowerCase();
    this.#recent.delete(hash);
    this.#recent.set(hash, { present, at: this.#now() });
    while (this.#recent.size > this.#recentLimit)
      this.#recent.delete(this.#recent.keys().next().value!);
  }

  /** Record a blob this app just stored, which the snapshot can't know about */
  markStored(sha256Hex: string): void {
    this.record(sha256Hex, true);
  }

  /** Forget observations a new snapshot certainly includes */
  #supersede(filter: InventoryFilter): void {
    const cutoff = filter.snapshotAt * 1000 - CLOCK_SKEW_MS;
    for (const [hash, seen] of this.#recent)
      if (seen.at < cutoff) this.#recent.delete(hash);
  }

  async #refresh(): Promise<InventoryFilter | undefined> {
    try {
      const response = await this.#fetch(new URL("/inventory", this.base), {
        cache: "no-store",
        credentials: "omit",
        headers: this.#etag ? { "If-None-Match": this.#etag } : undefined,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (response.status === 304 && this.#filter) {
        this.#expires = this.#now() + reuseMs(response);
        return this.#filter;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      const filter = parseInventory(
        await readLimited(response, this.#maxBytes),
      );
      this.#filter = filter;
      this.#etag = response.headers.get("ETag") ?? undefined;
      this.#supersede(filter);
      this.#expires = this.#now() + reuseMs(response);
      return filter;
    } catch {
      // Unsupported or unavailable: don't ask again until the reuse window
      // passes, and keep a previous filter rather than none
      this.#expires = this.#now() + MIN_REUSE_MS;
      return this.#filter;
    }
  }
}

const inventories = new Map<string, BlobInventory>();

/** The shared inventory for a Blossom server */
export function getBlobInventory(base: string): BlobInventory {
  const key = new URL(base).origin;
  let inventory = inventories.get(key);
  if (!inventory) {
    inventory = new BlobInventory(base);
    inventories.set(key, inventory);
  }
  return inventory;
}
