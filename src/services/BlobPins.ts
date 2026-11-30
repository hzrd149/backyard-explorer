/**
 * Trust-on-first-use pins for media whose URL can't be verified by hash.
 *
 * Like SSH known_hosts: the first time media without a hash (or with a hash
 * its bytes don't match) is accepted, the sha256 of the bytes is pinned to the
 * URL. From then on the URL is served from the local Blossom cache by that
 * hash, and bytes fetched from the URL must match it.
 *
 * Pins live in IndexedDB, keyed by URL so a lookup is a single `get`, and are
 * mirrored in memory at startup so URL rewriting can stay synchronous. Records
 * are flat (see {@link BLOB_PIN_COLUMNS}) so they map one-to-one onto CSV rows
 * for export and import.
 */

/**
 * - `auto`: pinned without asking: media without a hash the first time it
 *   loaded, or media that didn't match its hash but was served successfully
 * - `accepted`: the user chose to trust bytes that didn't match the URL's
 *   declared hash, or that changed since they were pinned
 */
export type BlobPinTrust = "auto" | "accepted";

export interface BlobPin {
  /** Normalized URL (see {@link normalizePinUrl}), the primary key */
  url: string;
  /** Lowercase hex sha256 of the trusted bytes */
  sha256: string;
  trust: BlobPinTrust;
  /** The hash the URL or event claimed, when the trusted bytes didn't match it */
  declared?: string;
  /** MIME type the server reported */
  type?: string;
  /** Size in bytes */
  size?: number;
  /** Unix seconds the pin was created */
  created: number;
  /** Unix seconds the bytes were last seen matching the pin */
  verified: number;
}

/** Column order for CSV export and import */
export const BLOB_PIN_COLUMNS = [
  "url",
  "sha256",
  "trust",
  "declared",
  "type",
  "size",
  "created",
  "verified",
] as const satisfies readonly (keyof BlobPin)[];

const DB_NAME = "backyard-explorer";
const DB_VERSION = 1;
const STORE = "blob-pins";

const pins = new Map<string, BlobPin>();
let database: Promise<IDBDatabase | undefined> | undefined;

/**
 * The key a URL is pinned under: parsed and re-serialized (lowercase host,
 * default port dropped) without the fragment. The query is kept, since signed
 * URLs and size variants serve different bytes.
 */
export function normalizePinUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    parsed.hash = "";
    return parsed.href;
  } catch {
    return undefined;
  }
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDatabase(): Promise<IDBDatabase | undefined> {
  database ??= new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(undefined);
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: "url" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      console.warn("Blob pins are unavailable: IndexedDB failed", req.error);
      resolve(undefined);
    };
    req.onblocked = () => resolve(undefined);
  });
  return database;
}

async function write(
  run: (store: IDBObjectStore) => IDBRequest,
): Promise<void> {
  const db = await openDatabase();
  if (!db) return;
  try {
    await request(run(db.transaction(STORE, "readwrite").objectStore(STORE)));
  } catch (error) {
    console.warn("Failed to save blob pins", error);
  }
}

/** Load every pin into memory. Call once before media URLs are rewritten. */
export async function loadBlobPins(): Promise<void> {
  const db = await openDatabase();
  if (!db) return;
  try {
    const all = await request<BlobPin[]>(
      db.transaction(STORE).objectStore(STORE).getAll(),
    );
    for (const pin of all) pins.set(pin.url, pin);
  } catch (error) {
    console.warn("Failed to load blob pins", error);
  }
}

/** The pin for a URL, if it has one */
export function getBlobPin(url: string): BlobPin | undefined {
  const key = normalizePinUrl(url);
  return key ? pins.get(key) : undefined;
}

/** Create or replace a pin. Memory updates immediately; IndexedDB follows. */
export async function saveBlobPin(pin: BlobPin): Promise<BlobPin | undefined> {
  const url = normalizePinUrl(pin.url);
  if (!url || !/^[0-9a-f]{64}$/i.test(pin.sha256)) return undefined;
  const saved: BlobPin = {
    ...pin,
    url,
    sha256: pin.sha256.toLowerCase(),
    declared: pin.declared?.toLowerCase(),
  };
  pins.set(url, saved);
  await write((store) => store.put(saved));
  return saved;
}

/** Record that a URL's bytes still match its pin */
export function markBlobPinVerified(url: string): void {
  const pin = getBlobPin(url);
  if (!pin) return;
  const now = Math.floor(Date.now() / 1000);
  // Once an hour is plenty, and spares IndexedDB a write per image load
  if (now - pin.verified < 3600) return;
  void saveBlobPin({ ...pin, verified: now });
}

export async function removeBlobPin(url: string): Promise<void> {
  const key = normalizePinUrl(url);
  if (!key) return;
  pins.delete(key);
  await write((store) => store.delete(key));
}

export async function clearBlobPins(): Promise<void> {
  pins.clear();
  await write((store) => store.clear());
}

/** Every pin, in no particular order */
export function listBlobPins(): BlobPin[] {
  return [...pins.values()];
}
