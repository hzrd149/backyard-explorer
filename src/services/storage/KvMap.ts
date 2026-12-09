import { createSignal } from "solid-js";
import {
  checkEntry,
  checkKey,
  jsonBytes,
  type JsonValue,
  type KvNamespace,
} from "./KvBackend";

/** Wait this long after a change before writing, so bursts become one batch */
const FLUSH_DELAY_MS = 300;
/** Retry failed writes after this long */
const RETRY_DELAY_MS = 5_000;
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
 * One namespace, held in memory so reads are synchronous. Changes apply in
 * memory at once and are written to the backend in batches shortly after;
 * failed writes stay queued and are retried.
 */
export class KvMap {
  private data = new Map<string, JsonValue>();
  /** Keys written since the last flush; undefined marks a delete */
  private pending = new Map<string, JsonValue | undefined>();
  private clearing = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();

  private readonly pendingSignal = createSignal(0);
  private readonly errorSignal = createSignal<string | undefined>();
  /** Changes not yet written to the backend */
  readonly pendingWrites = this.pendingSignal[0];
  /** Why the last write failed, until a write succeeds */
  readonly lastError = this.errorSignal[0];

  readonly name: string;
  private readonly namespace: () => Promise<KvNamespace>;

  constructor(name: string, namespace: () => Promise<KvNamespace>) {
    this.name = name;
    this.namespace = namespace;
  }

  /** Replace the contents with everything in the backend namespace */
  async load(): Promise<void> {
    const ns = await this.namespace();
    const data = new Map<string, JsonValue>();
    for await (const [key, value] of ns.entries()) data.set(key, value);
    this.data = data;
  }

  get<T extends JsonValue = JsonValue>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }

  has(key: string): boolean {
    return this.data.has(key);
  }

  keys(): string[] {
    return [...this.data.keys()];
  }

  entries(): [string, JsonValue][] {
    return [...this.data.entries()];
  }

  get size(): number {
    return this.data.size;
  }

  /** Throws when the key or value is outside cvm-kv's limits */
  set(key: string, value: JsonValue): void {
    checkEntry(key, value);
    this.data.set(key, value);
    this.queueWrite(key, value);
  }

  delete(key: string): void {
    if (!this.data.has(key) && !this.pending.has(key)) return;
    this.data.delete(key);
    this.queueWrite(key, undefined);
  }

  clear(): void {
    this.data.clear();
    this.pending.clear();
    this.clearing = true;
    this.changed();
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

  private queueWrite(key: string, value: JsonValue | undefined): void {
    this.pending.set(key, value);
    this.changed();
  }

  private changed(): void {
    this.pendingSignal[1](this.pending.size + (this.clearing ? 1 : 0));
    this.schedule(FLUSH_DELAY_MS);
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush().catch(() => {});
    }, delay);
  }

  /** Write queued changes now; rejects if the write fails (it stays queued) */
  flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const run = this.queue.catch(() => {}).then(() => this.writePending());
    this.queue = run;
    return run;
  }

  private async writePending(): Promise<void> {
    if (!this.clearing && !this.pending.size) return;
    const ns = await this.namespace();
    const clearing = this.clearing;
    const batch = this.pending;
    this.clearing = false;
    this.pending = new Map();
    try {
      if (clearing) await ns.clear();
      const sets: [string, JsonValue][] = [];
      const deletes: string[] = [];
      for (const [key, value] of batch) {
        if (value === undefined) deletes.push(key);
        else sets.push([key, value]);
      }
      await ns.setMany(sets);
      await ns.deleteMany(deletes);
      this.errorSignal[1](undefined);
    } catch (error) {
      // Requeue under anything newer, unless the namespace was cleared since
      if (!this.clearing)
        for (const [key, value] of batch)
          if (!this.pending.has(key)) this.pending.set(key, value);
      this.clearing ||= clearing;
      this.errorSignal[1](
        error instanceof Error ? error.message : String(error),
      );
      this.schedule(RETRY_DELAY_MS);
      throw error;
    } finally {
      this.pendingSignal[1](this.pending.size + (this.clearing ? 1 : 0));
    }
  }
}
