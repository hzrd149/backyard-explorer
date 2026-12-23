import type { JsonValue } from "@hzrd149/cvm-kv";

export type { JsonValue };

/** What a namespace's local copy knows about a key, without asking a server */
export interface KvCached {
  /** False when only the server can tell */
  known: boolean;
  /** Undefined when the key is absent, or not known */
  value?: JsonValue;
}

/** One key-value namespace on a storage backend */
export interface KvNamespace {
  /**
   * Every entry, in no particular order. On a remote server this reads the
   * whole namespace: use it only for data that is needed in full, or for an
   * explicit copy or export.
   */
  entries(): AsyncIterable<[string, JsonValue]>;
  /** The value of each key, undefined where the key is absent */
  getMany(keys: readonly string[]): Promise<(JsonValue | undefined)[]>;
  /** Answer keys from a local copy, on a backend that keeps one */
  getCached?(keys: readonly string[]): Promise<KvCached[]>;
  /** Whether the namespace holds anything, without reading it all */
  hasEntries(): Promise<boolean>;
  /** Write entries; the backend splits them into batches it accepts */
  setMany(entries: readonly (readonly [string, JsonValue])[]): Promise<void>;
  deleteMany(keys: readonly string[]): Promise<void>;
  /** Remove every entry in the namespace */
  clear(): Promise<void>;
}

/** Where the app's portable data is stored: this browser, or a remote CVM KV server */
export interface KvBackend {
  readonly kind: "local" | "cvm";
  namespace(name: string): KvNamespace;
  close(): Promise<void>;
}

/** The most items a cvm-kv batch call accepts */
export const MAX_BATCH = 128;
/** The largest JSON-encoded value cvm-kv stores, in UTF-8 bytes */
export const MAX_VALUE_BYTES = 32 * 1024;
/** The longest key or namespace cvm-kv accepts, in UTF-16 code units */
export const MAX_KEY_LENGTH = 255;

export function chunks<T>(items: readonly T[], size = MAX_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

const encoder = new TextEncoder();

/** The UTF-8 size of a value's JSON encoding */
export function jsonBytes(value: JsonValue): number {
  return encoder.encode(JSON.stringify(value)).length;
}

/** Throws when a key or value is outside cvm-kv's limits, so both backends hold the same data */
export function checkEntry(key: string, value: JsonValue): void {
  checkKey(key);
  const size = jsonBytes(value);
  if (size > MAX_VALUE_BYTES)
    throw new Error(
      `The value for "${key}" is ${Math.ceil(size / 1024)} KiB; values are limited to 32 KiB`,
    );
}

export function checkKey(key: string): void {
  if (!key || key.length > MAX_KEY_LENGTH || key.includes("\0"))
    throw new Error(`Invalid storage key "${key.slice(0, 40)}"`);
}
