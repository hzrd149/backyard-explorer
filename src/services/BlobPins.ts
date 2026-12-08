import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { untrack } from "solid-js";
import { createStore } from "solid-js/store";

/**
 * Trust-on-first-use pins for media whose URL can't be verified by hash.
 *
 * Like SSH known_hosts: the first time media without a hash (or with a hash
 * its bytes don't match) is accepted, the sha256 of the bytes is pinned to the
 * URL. From then on the URL is served from the local Blossom cache by that
 * hash, and bytes fetched from the URL must match it.
 *
 * A pin exists only for media that was downloaded, hashed and trusted at that
 * hash, so a record is just two hashes: of the normalized URL, and of the
 * bytes. Storing the URL's hash rather than the URL gives fixed-size records
 * and keeps exported pins from listing where media came from. Pins live in
 * IndexedDB, keyed by URL hash so a lookup is a single `get`, and are mirrored
 * in memory at startup so URL rewriting can stay synchronous. Each record maps
 * one-to-one onto a CSV row (see {@link BLOB_PIN_COLUMNS}).
 */

export interface BlobPin {
  /** Lowercase hex sha256 of the normalized URL (see {@link hashPinUrl}), the primary key */
  urlHash: string;
  /** Lowercase hex sha256 of the trusted bytes */
  sha256: string;
}

/** Column order for CSV export and import */
export const BLOB_PIN_COLUMNS = [
  "urlHash",
  "sha256",
] as const satisfies readonly (keyof BlobPin)[];

const DB_NAME = "backyard-explorer";
/** 2: records are { urlHash, sha256 } instead of URLs with trust metadata */
const DB_VERSION = 2;
const STORE = "blob-pins";

const HEX64 = /^[0-9a-f]{64}$/i;

/** URL hash → pin */
const [pins, setPins] = createStore<Record<string, BlobPin | undefined>>({});
let database: Promise<IDBDatabase> | undefined;

/**
 * The canonical form of a URL: parsed and re-serialized (lowercase host,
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

/** The key a URL is pinned under: the sha256 of its normalized form */
export function hashPinUrl(url: string): string | undefined {
  const normalized = normalizePinUrl(url);
  return normalized && bytesToHex(sha256(utf8ToBytes(normalized)));
}

/** A valid pin with lowercase hashes, or undefined */
function toPin(urlHash: string, hash: string): BlobPin | undefined {
  if (!HEX64.test(urlHash) || !HEX64.test(hash)) return undefined;
  return { urlHash: urlHash.toLowerCase(), sha256: hash.toLowerCase() };
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Re-key version 1 records ({ url, sha256, trust, … }) by URL hash */
function migrateFromV1(db: IDBDatabase, tx: IDBTransaction): void {
  const read = tx.objectStore(STORE).getAll();
  read.onsuccess = () => {
    const old = read.result as { url?: string; sha256?: string }[];
    db.deleteObjectStore(STORE);
    const store = db.createObjectStore(STORE, { keyPath: "urlHash" });
    for (const record of old) {
      const urlHash = record.url && hashPinUrl(record.url);
      const pin = urlHash && record.sha256 && toPin(urlHash, record.sha256);
      if (pin) store.put(pin);
    }
  };
}

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined")
      throw new Error("IndexedDB is unavailable; pins cannot be stored");
    let blocked = false;
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "urlHash" });
      } else if (event.oldVersion < 2) {
        migrateFromV1(db, req.transaction!);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onclose = () => {
        database = undefined;
      };
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => {
      blocked = true;
      reject(new Error("Close other Backyard Explorer tabs, then try again"));
    };
  }).catch((error) => {
    database = undefined;
    throw error;
  });
  return database;
}

async function write(run: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(tx.error ?? new Error("Pin storage transaction was aborted"));
    try {
      run(tx.objectStore(STORE));
    } catch (error) {
      // A synchronous put failure must also roll back rows already queued.
      tx.abort();
      reject(error);
    }
  });
}

/** Load every pin into memory. Call once before media URLs are rewritten. */
export async function loadBlobPins(): Promise<void> {
  try {
    const db = await openDatabase();
    const all = await request<BlobPin[]>(
      db.transaction(STORE).objectStore(STORE).getAll(),
    );
    for (const record of all) {
      const pin = toPin(record.urlHash, record.sha256);
      if (pin) setPins(pin.urlHash, pin);
    }
  } catch (error) {
    console.warn("Failed to load blob pins", error);
  }
}

/** The pin for a URL, if it has one */
export function getBlobPin(url: string): BlobPin | undefined {
  // Pinning the displayed URL must not trigger a new media request.
  return untrack(() => observeBlobPin(url));
}

export function observeBlobPin(url: string): BlobPin | undefined {
  const urlHash = hashPinUrl(url);
  return urlHash ? pins[urlHash] : undefined;
}

/**
 * Trust a URL at a hash, replacing any earlier pin for it once committed.
 * Returns undefined for an invalid URL or hash.
 */
export async function saveBlobPin(
  url: string,
  hash: string,
): Promise<BlobPin | undefined> {
  const urlHash = hashPinUrl(url);
  const pin = urlHash && toPin(urlHash, hash);
  if (!pin) return undefined;
  await write((store) => store.put(pin));
  setPins(pin.urlHash, pin);
  return pin;
}

export async function removeBlobPin(url: string): Promise<void> {
  const urlHash = hashPinUrl(url);
  if (!urlHash) return;
  await write((store) => store.delete(urlHash));
  setPins(urlHash, undefined);
}

export async function clearBlobPins(): Promise<void> {
  await write((store) => store.clear());
  setPins(Object.keys(pins), undefined);
}

/** Every pin, in no particular order */
export function listBlobPins(): BlobPin[] {
  return Object.values(pins)
    .filter((pin): pin is BlobPin => !!pin)
    .map((pin) => ({ ...pin }));
}

/** Trust many pins at once, e.g. from an import, in one IndexedDB transaction */
export async function saveBlobPins(list: BlobPin[]): Promise<void> {
  if (!list.length) return;
  await write((store) => {
    for (const pin of list) store.put(pin);
  });
  for (const pin of list) setPins(pin.urlHash, pin);
}

const CSV_HEADER = BLOB_PIN_COLUMNS.join(",");

/** Pins as CSV: an `urlHash,sha256` header, then one row per pin (CRLF) */
export function blobPinsToCsv(list: BlobPin[]): string {
  const rows = list.map((pin) => BLOB_PIN_COLUMNS.map((c) => pin[c]).join(","));
  return [CSV_HEADER, ...rows].map((row) => `${row}\r\n`).join("");
}

export interface ParsedBlobPins {
  /** Valid pins, one per URL hash (the last row for a URL hash wins) */
  pins: BlobPin[];
  /** 1-based line numbers of rows that weren't two 64-character hex hashes */
  skipped: number[];
}

/**
 * Read pins from CSV. The header row is optional, blank lines are ignored,
 * and hashes are lowercased.
 */
export function parseBlobPinsCsv(text: string): ParsedBlobPins {
  const found = new Map<string, BlobPin>();
  const skipped: number[] = [];
  let first = true;
  text
    .replace(/^\uFEFF/, "")
    .split(/\r\n|\n|\r/)
    .forEach((line, index) => {
      if (!line.trim()) return;
      const fields = line.split(",").map((f) => f.trim().replace(/^"|"$/g, ""));
      const isHeader =
        first && fields.join(",").toLowerCase() === CSV_HEADER.toLowerCase();
      first = false;
      if (isHeader) return;
      const pin = fields.length === 2 ? toPin(fields[0], fields[1]) : undefined;
      if (!pin) {
        skipped.push(index + 1);
        return;
      }
      found.delete(pin.urlHash);
      found.set(pin.urlHash, pin);
    });
  return { pins: [...found.values()], skipped };
}
