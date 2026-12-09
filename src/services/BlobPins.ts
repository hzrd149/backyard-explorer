import { untrack } from "solid-js";
import { createStore } from "solid-js/store";
import { hashPinUrl, normalizePinUrl } from "./PinUrls";
import { initStorage, storageMap } from "./storage/StorageManager";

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
 * and keeps exported pins from listing where media came from. Pins live in the
 * "pins" storage namespace (IndexedDB, or a remote CVM KV server), keyed by
 * URL hash, and are mirrored in memory at startup so URL rewriting can stay synchronous. Each record maps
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

const HEX64 = /^[0-9a-f]{64}$/i;

/** URL hash → pin */
const [pins, setPins] = createStore<Record<string, BlobPin | undefined>>({});

/** URL hash → sha256, in this browser or on the remote storage server */
const stored = () => storageMap("pins");

export { normalizePinUrl, hashPinUrl };

/** A valid pin with lowercase hashes, or undefined */
function toPin(urlHash: string, hash: string): BlobPin | undefined {
  if (!HEX64.test(urlHash) || !HEX64.test(hash)) return undefined;
  return { urlHash: urlHash.toLowerCase(), sha256: hash.toLowerCase() };
}

/** Load every pin into memory. Call once before media URLs are rewritten. */
export async function loadBlobPins(): Promise<void> {
  try {
    await initStorage();
    for (const [urlHash, hash] of stored().entries()) {
      const pin = typeof hash === "string" ? toPin(urlHash, hash) : undefined;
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
 * Trust a URL at a hash, replacing any earlier pin for it. The pin applies at
 * once and is written in the background (retried if the write fails).
 * Returns undefined for an invalid URL or hash.
 */
export async function saveBlobPin(
  url: string,
  hash: string,
): Promise<BlobPin | undefined> {
  const urlHash = hashPinUrl(url);
  const pin = urlHash && toPin(urlHash, hash);
  if (!pin) return undefined;
  stored().set(pin.urlHash, pin.sha256);
  setPins(pin.urlHash, pin);
  return pin;
}

export async function removeBlobPin(url: string): Promise<void> {
  const urlHash = hashPinUrl(url);
  if (!urlHash) return;
  stored().delete(urlHash);
  setPins(urlHash, undefined);
}

export async function clearBlobPins(): Promise<void> {
  stored().clear();
  await stored().flush();
  setPins(Object.keys(pins), undefined);
}

/** Every pin, in no particular order */
export function listBlobPins(): BlobPin[] {
  return Object.values(pins)
    .filter((pin): pin is BlobPin => !!pin)
    .map((pin) => ({ ...pin }));
}

/** Trust many pins at once, e.g. from an import, all or none where the backend allows */
export async function saveBlobPins(list: BlobPin[]): Promise<void> {
  if (!list.length) return;
  await stored().commit(list.map((pin) => [pin.urlHash, pin.sha256]));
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
