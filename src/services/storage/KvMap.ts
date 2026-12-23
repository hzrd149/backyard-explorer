import {
  checkEntry,
  checkKey,
  jsonBytes,
  type JsonValue,
  type KvNamespace,
} from "./KvBackend";
import { KvWriter, type KvWriterOptions } from "./KvWriter";

/**
 * Values larger than this are split into parts. Small values keep a remote
 * server's scan pages small enough to arrive in one Nostr event.
 */
const SPLIT_BYTES = 8 * 1024;
/** Characters of JSON per part; at most 3 UTF-8 bytes each, so under 9 KiB */
const PART_CHARS = 3_000;

interface PartsMarker {
  $parts: number;
}

function isPartsMarker(value: unknown): value is PartsMarker {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Partial<PartsMarker>).$parts === "number"
  );
}

function partKey(key: string, index: number): string {
  return `${key}#${index}`;
}

/**
 * One namespace, held in memory so reads are synchronous. It starts empty and
 * is filled either with chosen keys ({@link loadKeys}, one batched read) or in
 * full ({@link load}, which reads the whole namespace). Changes apply in
 * memory at once and are written to the backend in batches shortly after;
 * failed writes stay queued and are retried.
 */
export class KvMap {
  private data = new Map<string, JsonValue>();
  /** Keys whose value (or absence) has been read, while not loaded in full */
  private known = new Set<string>();
  /** Every entry of the namespace is in memory */
  private complete = false;
  private loading: Promise<void> | undefined;
  /** Keys read before they were loaded, reported once */
  private warned = new Set<string>();
  private readonly writer: KvWriter;
  private readonly refreshListeners = new Set<(keys: string[]) => void>();

  /** Changes not yet written to the backend */
  readonly pendingWrites: () => number;
  /** Why the last write failed, until a write succeeds */
  readonly lastError: () => string | undefined;

  readonly name: string;
  private readonly namespace: () => Promise<KvNamespace>;

  constructor(
    name: string,
    namespace: () => Promise<KvNamespace>,
    options?: KvWriterOptions,
  ) {
    this.name = name;
    this.namespace = namespace;
    this.writer = new KvWriter(name, namespace, options);
    this.pendingWrites = this.writer.pendingWrites;
    this.lastError = this.writer.lastError;
  }

  /** Whether every entry is in memory */
  isLoaded(): boolean {
    return this.complete;
  }

  /**
   * Read the whole namespace into memory, keeping changes made since that
   * aren't written yet. Use {@link ensureLoaded} to read it only once.
   */
  async load(): Promise<void> {
    const ns = await this.namespace();
    const data = new Map<string, JsonValue>();
    for await (const [key, value] of ns.entries()) data.set(key, value);
    // Queued changes are newer than what the backend returned
    if (this.writer.isClearing()) data.clear();
    for (const [key, value] of this.writer.queuedEntries()) {
      if (value === undefined) data.delete(key);
      else data.set(key, value);
    }
    this.data = data;
    this.known.clear();
    this.complete = true;
  }

  /** Read the whole namespace once; later calls share the first read */
  ensureLoaded(): Promise<void> {
    if (this.complete) return Promise.resolve();
    this.loading ??= this.load().catch((error) => {
      this.loading = undefined;
      throw error;
    });
    return this.loading;
  }

  /**
   * Read chosen keys in one batched request, without reading the rest of the
   * namespace. With `large`, values stored with {@link setLarge} are read
   * with their parts.
   */
  async loadKeys(keys: readonly string[], large = false): Promise<void> {
    if (this.complete) return;
    const ns = await this.namespace();
    const values = await ns.getMany(keys);
    const parts: string[] = [];
    keys.forEach((key, i) => {
      this.apply(key, values[i]);
      const value = this.data.get(key);
      if (large && isPartsMarker(value))
        for (let p = 0; p < value.$parts; p++) parts.push(partKey(key, p));
    });
    if (parts.length) {
      const partValues = await ns.getMany(parts);
      parts.forEach((key, i) => this.apply(key, partValues[i]));
    }
  }

  /**
   * Read chosen keys again after the backend's copy of them changed, telling
   * {@link onRefresh} listeners which values are now different
   */
  async refreshKeys(keys: readonly string[], large = false): Promise<void> {
    const ns = await this.namespace();
    const fresh = new KvMap(this.name, async () => ns);
    await fresh.loadKeys(keys, large);
    const changed: string[] = [];
    for (const key of keys) {
      // A change made here meanwhile is newer
      if (this.writer.queued(key).queued || this.writer.isClearing()) continue;
      const before = JSON.stringify(this.getLarge(key));
      if (JSON.stringify(fresh.getLarge(key)) === before) continue;
      const old = this.data.get(key);
      if (large && isPartsMarker(old))
        for (let i = 0; i < old.$parts; i++) this.data.delete(partKey(key, i));
      this.data.delete(key);
      for (const [k, value] of fresh.data)
        if (k === key || (large && k.startsWith(`${key}#`)))
          this.data.set(k, value);
      changed.push(key);
    }
    if (changed.length)
      for (const listener of this.refreshListeners) listener(changed);
  }

  /**
   * Listen for keys whose value was changed by another device, as found by
   * {@link refreshKeys}; returns the unsubscribe
   */
  onRefresh(listener: (keys: string[]) => void): () => void {
    this.refreshListeners.add(listener);
    return () => void this.refreshListeners.delete(listener);
  }

  /** Take a value read from the backend, unless a newer change is queued */
  private apply(key: string, value: JsonValue | undefined): void {
    if (this.complete) return;
    this.known.add(key);
    if (this.writer.queued(key).queued || this.writer.isClearing()) return;
    if (value === undefined) this.data.delete(key);
    else this.data.set(key, value);
  }

  /** In development, report reads of keys that were never loaded */
  private check(key: string): void {
    if (this.complete || this.known.has(key) || this.data.has(key)) return;
    if (this.warned.has(key) || !import.meta.env?.DEV) return;
    this.warned.add(key);
    console.warn(
      `Storage: ${this.name} "${key}" was read before it was loaded`,
    );
  }

  get<T extends JsonValue = JsonValue>(key: string): T | undefined {
    this.check(key);
    return this.data.get(key) as T | undefined;
  }

  has(key: string): boolean {
    this.check(key);
    return this.data.has(key);
  }

  /** The keys in memory: all of them only once the namespace is loaded in full */
  keys(): string[] {
    this.checkWhole();
    return [...this.data.keys()];
  }

  entries(): [string, JsonValue][] {
    this.checkWhole();
    return [...this.data.entries()];
  }

  get size(): number {
    this.checkWhole();
    return this.data.size;
  }

  private checkWhole(): void {
    if (this.complete || this.warned.has("") || !import.meta.env?.DEV) return;
    this.warned.add("");
    console.warn(
      `Storage: ${this.name} was listed before it was loaded in full`,
    );
  }

  /** Throws when the key or value is outside cvm-kv's limits */
  set(key: string, value: JsonValue): void {
    checkEntry(key, value);
    this.data.set(key, value);
    this.writer.set(key, value);
  }

  delete(key: string): void {
    if (
      (this.complete || this.known.has(key)) &&
      !this.data.has(key) &&
      !this.writer.queued(key).queued
    )
      return;
    this.data.delete(key);
    this.writer.delete(key);
  }

  /** Empty the namespace */
  clear(): void {
    this.data.clear();
    this.known.clear();
    this.complete = true;
    this.writer.clear();
  }

  /**
   * Write entries now, all or none on a backend that supports it, and apply
   * them in memory only once written.
   */
  async commit(
    sets: readonly (readonly [string, JsonValue])[],
    deletes: readonly string[] = [],
  ): Promise<void> {
    for (const [key, value] of sets) checkEntry(key, value);
    for (const key of deletes) checkKey(key);
    await this.flush();
    const ns = await this.namespace();
    await ns.setMany(sets);
    await ns.deleteMany(deletes);
    for (const [key, value] of sets) this.data.set(key, value);
    for (const key of deletes) this.data.delete(key);
  }

  /** Write every queued change now; rejects if the write fails (it stays queued) */
  flush(): Promise<void> {
    return this.writer.flush();
  }

  /**
   * Make the namespace hold exactly these entries, writing only the ones that
   * changed. Values over the size limit are skipped with a warning.
   */
  replaceAll(record: Record<string, JsonValue>): void {
    for (const key of this.keys()) if (!(key in record)) this.delete(key);
    for (const [key, value] of Object.entries(record)) {
      if (JSON.stringify(this.data.get(key)) === JSON.stringify(value))
        continue;
      try {
        this.set(key, value);
      } catch (error) {
        console.warn(`Couldn't store ${this.name} ${key}`, error);
      }
    }
  }

  /** Store a value that may be over 32 KiB, split into parts when it is */
  setLarge(key: string, value: JsonValue): void {
    this.deleteParts(key);
    if (jsonBytes(value) <= SPLIT_BYTES) {
      this.set(key, value);
      return;
    }
    const json = JSON.stringify(value);
    const count = Math.ceil(json.length / PART_CHARS);
    for (let i = 0; i < count; i++)
      this.set(
        partKey(key, i),
        json.slice(i * PART_CHARS, (i + 1) * PART_CHARS),
      );
    this.set(key, { $parts: count });
  }

  /** A value stored with {@link setLarge} */
  getLarge<T extends JsonValue = JsonValue>(key: string): T | undefined {
    const value = this.data.get(key);
    if (!isPartsMarker(value)) return value as T | undefined;
    let json = "";
    for (let i = 0; i < value.$parts; i++) {
      const part = this.data.get(partKey(key, i));
      if (typeof part !== "string") return undefined;
      json += part;
    }
    try {
      return JSON.parse(json) as T;
    } catch {
      return undefined;
    }
  }

  deleteLarge(key: string): void {
    this.deleteParts(key);
    this.delete(key);
  }

  /** Whether a key is one of the parts of a large value */
  static isPartKey(key: string): boolean {
    return /#\d+$/.test(key);
  }

  private deleteParts(key: string): void {
    const value = this.data.get(key);
    if (!isPartsMarker(value)) return;
    for (let i = 0; i < value.$parts; i++) this.delete(partKey(key, i));
  }
}
