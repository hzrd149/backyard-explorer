import {
  checkEntry,
  MAX_BATCH,
  type JsonValue,
  type KvNamespace,
} from "./KvBackend";
import { KvWriter, type KvWriterOptions } from "./KvWriter";

/**
 * A namespace read one key at a time, for data too large to load in full
 * (such as media pins, one per URL ever trusted). Lookups made close together
 * are gathered into one batched read, at most a few reads run at once, each
 * read has a deadline, and the answers (including "absent") are kept in a
 * bounded LRU cache, so a key is read at most once while it stays cached.
 * Writes are gathered and written in batches like {@link KvMap}'s.
 */

export interface KvLoaderOptions extends KvWriterOptions {
  /** How long to gather lookups before reading them in one request */
  batchDelayMs?: number;
  /** The most keys one read asks for (the backend may split it further) */
  maxBatch?: number;
  /** The most reads running at once */
  maxInFlight?: number;
  /** A read that takes longer than this fails its lookups */
  timeoutMs?: number;
  /** The most answers kept; the least recently used are forgotten first */
  cacheSize?: number;
  /** After a failed read, background lookups of its keys wait this long */
  retryAfterMs?: number;
}

/** What is known about a key */
export type KvLookup =
  | { state: "unknown" }
  | { state: "missing" }
  | { state: "found"; value: JsonValue };

/**
 * Called when a key's known value changes: a value, null once it is known to
 * be absent, or undefined when it is forgotten (no longer known). `source`
 * says whether it was read from the backend or written here.
 */
export type KvLoaderListener = (
  key: string,
  value: JsonValue | null | undefined,
  source: "read" | "write",
) => void;

interface Waiter {
  resolve: (value: JsonValue | undefined) => void;
  reject: (error: unknown) => void;
}

export class LookupTimeoutError extends Error {
  constructor(ms: number) {
    super(`Storage lookup timed out after ${Math.round(ms / 1000)} s`);
    this.name = "LookupTimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new LookupTimeoutError(ms)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class KvLoader {
  readonly name: string;
  private readonly namespace: () => Promise<KvNamespace>;
  private readonly writer: KvWriter;
  private readonly batchDelayMs: number;
  private readonly maxBatch: number;
  private readonly maxInFlight: number;
  private readonly timeoutMs: number;
  private readonly cacheSize: number;
  private readonly retryAfterMs: number;

  /** Known answers in least-recently-used order; null means absent */
  private cache = new Map<string, JsonValue | null>();
  /** Keys waiting for the next read, with whoever awaits them */
  private queued = new Map<string, Waiter[]>();
  /** Keys being read, with whoever awaits them */
  private reading = new Map<string, Waiter[]>();
  /** When a read of a key last failed */
  private failedAt = new Map<string, number>();
  private running = 0;
  /** Whether the backend keeps a local copy, once known */
  private local: boolean | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped by {@link clear}, so reads started before it are ignored */
  private generation = 0;
  /** Cleared this session: keys not written since are known to be absent */
  private emptied = false;
  private listeners = new Set<KvLoaderListener>();

  /** Changes not yet written to the backend */
  readonly pendingWrites: () => number;
  /** Why the last write failed, until a write succeeds */
  readonly lastError: () => string | undefined;

  constructor(
    name: string,
    namespace: () => Promise<KvNamespace>,
    options: KvLoaderOptions = {},
  ) {
    this.name = name;
    this.namespace = namespace;
    this.writer = new KvWriter(name, namespace, options);
    this.pendingWrites = this.writer.pendingWrites;
    this.lastError = this.writer.lastError;
    this.batchDelayMs = options.batchDelayMs ?? 20;
    this.maxBatch = Math.min(options.maxBatch ?? MAX_BATCH, MAX_BATCH);
    this.maxInFlight = options.maxInFlight ?? 2;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.cacheSize = options.cacheSize ?? 10_000;
    this.retryAfterMs = options.retryAfterMs ?? 30_000;
  }

  /** Listen for keys whose known value changes; returns the unsubscribe */
  onChange(listener: KvLoaderListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get queuedReads(): number {
    return this.queued.size;
  }

  /** What is known about a key now, without reading it */
  peek(key: string): KvLookup {
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      // Most recently used goes to the end
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached === null
        ? { state: "missing" }
        : { state: "found", value: cached };
    }
    if (this.emptied) return { state: "missing" };
    return { state: "unknown" };
  }

  /**
   * Read a key in the background if it isn't known yet; {@link onChange}
   * reports the answer. Keys whose last read failed wait a while first.
   */
  request(key: string): void {
    if (this.peek(key).state !== "unknown") return;
    if (this.queued.has(key) || this.reading.has(key)) return;
    const failed = this.failedAt.get(key);
    if (failed !== undefined && Date.now() - failed < this.retryAfterMs) return;
    this.enqueue(key);
  }

  /** A key's value, read in the next batch unless it is known; rejects if the read fails */
  get(key: string): Promise<JsonValue | undefined> {
    const known = this.peek(key);
    if (known.state === "found") return Promise.resolve(known.value);
    if (known.state === "missing") return Promise.resolve(undefined);
    return new Promise((resolve, reject) =>
      this.enqueue(key, { resolve, reject }),
    );
  }

  private enqueue(key: string, waiter?: Waiter): void {
    const reading = this.reading.get(key);
    if (reading) {
      if (waiter) reading.push(waiter);
      return;
    }
    const waiters = this.queued.get(key) ?? [];
    if (waiter) waiters.push(waiter);
    this.queued.set(key, waiters);
    if (this.timer === undefined)
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.answerCached()
          .catch(() => {})
          .then(() => this.pump());
      }, this.batchDelayMs);
  }

  /**
   * Answer queued keys from the backend's local copy, when it keeps one, so
   * they don't wait behind (or fail with) reads that need the server
   */
  private async answerCached(): Promise<void> {
    if (this.local === false) return;
    const generation = this.generation;
    const ns = await this.namespace();
    this.local = !!ns.getCached;
    const keys = [...this.queued.keys()];
    if (!ns.getCached || !keys.length) return;
    const cached = await ns.getCached(keys);
    if (generation !== this.generation) return;
    keys.forEach((key, i) => {
      const waiters = this.queued.get(key);
      if (!cached[i].known || !waiters) return;
      this.queued.delete(key);
      // A write made meanwhile is newer than the answer
      if (!this.cache.has(key) && !this.writer.queued(key).queued)
        this.store(key, cached[i].value ?? null, "read");
      const known = this.peek(key);
      for (const waiter of waiters)
        waiter.resolve(known.state === "found" ? known.value : undefined);
    });
  }

  /** Start reads for queued keys, up to the limit on reads at once */
  private pump(): void {
    while (this.running < this.maxInFlight && this.queued.size) {
      const keys = [...this.queued.keys()].slice(0, this.maxBatch);
      for (const key of keys) {
        this.reading.set(key, this.queued.get(key)!);
        this.queued.delete(key);
      }
      this.running++;
      void this.read(keys).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private async read(keys: string[]): Promise<void> {
    const generation = this.generation;
    const read = this.namespace().then((ns) => ns.getMany(keys));
    // An answer that comes after the deadline is still worth keeping
    read
      .then((values) => {
        if (generation !== this.generation) return;
        keys.forEach((key, i) => {
          // A write made meanwhile is newer than the answer
          if (this.cache.has(key) || this.writer.queued(key).queued) return;
          this.store(key, values[i] ?? null, "read");
        });
      })
      .catch(() => {});
    try {
      await withTimeout(read, this.timeoutMs);
      for (const key of keys) {
        this.failedAt.delete(key);
        const known = this.peek(key);
        const value = known.state === "found" ? known.value : undefined;
        for (const waiter of this.reading.get(key) ?? []) waiter.resolve(value);
      }
    } catch (error) {
      const now = Date.now();
      for (const key of keys) {
        this.failedAt.set(key, now);
        for (const waiter of this.reading.get(key) ?? []) waiter.reject(error);
      }
      console.warn(`Couldn't read ${keys.length} ${this.name} keys`, error);
    } finally {
      for (const key of keys) this.reading.delete(key);
    }
  }

  private store(
    key: string,
    value: JsonValue | null,
    source: "read" | "write",
  ): void {
    this.cache.delete(key);
    this.cache.set(key, value);
    this.notify(key, value, source);
    this.evict();
  }

  /** Forget the least recently used answers past the cache size */
  private evict(): void {
    if (this.cache.size <= this.cacheSize) return;
    let excess = this.cache.size - this.cacheSize;
    for (const key of this.cache.keys()) {
      if (excess <= 0) break;
      // An unwritten change must stay readable
      if (this.writer.queued(key).queued) continue;
      this.cache.delete(key);
      this.notify(key, undefined, "write");
      excess--;
    }
  }

  private notify(
    key: string,
    value: JsonValue | null | undefined,
    source: "read" | "write",
  ): void {
    for (const listener of this.listeners) listener(key, value, source);
  }

  /** Set a key now and write it shortly; throws outside cvm-kv's limits */
  set(key: string, value: JsonValue): void {
    checkEntry(key, value);
    this.writer.set(key, value);
    this.store(key, value, "write");
  }

  delete(key: string): void {
    this.writer.delete(key);
    this.store(key, null, "write");
  }

  /** Empty the namespace */
  clear(): void {
    this.generation++;
    this.emptied = true;
    const known = [...this.cache.keys()];
    this.cache.clear();
    for (const key of known) this.notify(key, null, "write");
    // Reads already sent answer from before the clear: the keys are absent
    for (const waiters of [...this.queued.values(), ...this.reading.values()])
      for (const waiter of waiters) waiter.resolve(undefined);
    this.queued.clear();
    this.writer.clear();
  }

  /**
   * Write entries now, all or none on a backend that supports it, and apply
   * them only once written
   */
  async commit(sets: readonly (readonly [string, JsonValue])[]): Promise<void> {
    for (const [key, value] of sets) checkEntry(key, value);
    await this.writer.flush();
    const ns = await this.namespace();
    await ns.setMany(sets);
    for (const [key, value] of sets) this.store(key, value, "write");
  }

  /** Write every queued change now; rejects if the write fails (it stays queued) */
  flush(): Promise<void> {
    return this.writer.flush();
  }

  /**
   * Every entry, read from the backend in full. For explicit exports only:
   * on a remote server this reads the whole namespace. Doesn't fill the cache.
   */
  async *entries(): AsyncIterable<[string, JsonValue]> {
    await this.flush().catch(() => {});
    const queued = new Map(this.writer.queuedEntries());
    if (!this.writer.isClearing()) {
      const ns = await this.namespace();
      for await (const [key, value] of ns.entries())
        if (!queued.has(key)) yield [key, value];
    }
    for (const [key, value] of queued)
      if (value !== undefined) yield [key, value];
  }
}
