import { createSignal } from "solid-js";
import { milestone } from "../Diagnostics";
import { FlushTimer } from "./FlushTimer";
import {
  chunks,
  type JsonValue,
  type KvBackend,
  type KvCached,
  type KvNamespace,
} from "./KvBackend";
import { kvBatch } from "./KvDiagnostics";
import { REMOTE_WRITE_DELAY_MS, REMOTE_WRITE_MAX_DELAY_MS } from "./KvWriter";

/**
 * A copy of a remote server's namespaces in this browser's IndexedDB. Reads
 * and writes use the copy, so the app starts and works while the server can't
 * be reached. Each write also marks its key as unsent, in the same
 * transaction; unsent keys are sent in debounced batches, and stay marked
 * across reloads until the server has them. Only a key's latest value is
 * sent, however often it changed.
 *
 * cvm-kv has no versions or change feed, so the last device to send a key
 * wins: values read from the server replace the copy's, except unsent ones.
 */

const DB_VERSION = 1;
/** { ns, key, value } */
const KV_STORE = "kv";
/** Keys changed here and not sent yet: { ns, key, seq, writer } */
const UNSENT_STORE = "unsent";
/** Namespaces emptied here before their unsent keys were set: { ns, seq, writer } */
const CLEARS_STORE = "clears";
/** What was read from the server at least once: { ns, startup?, full? } */
const PULLED_STORE = "pulled";
const ALL_STORES = [KV_STORE, UNSENT_STORE, CLEARS_STORE, PULLED_STORE];

const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 5 * 60_000;

interface KvRecord {
  ns: string;
  key: string;
  value: JsonValue;
}

/** Identifies one change, so sending it doesn't unmark a newer one */
interface Revision {
  /** Orders changes, so a large value's marker is sent after its parts */
  seq: number;
  /** The tab that made the change */
  writer: string;
}

interface UnsentRecord extends Revision {
  ns: string;
  key: string;
}

interface ClearRecord extends Revision {
  ns: string;
}

interface PulledRecord {
  ns: string;
  startup?: boolean;
  full?: boolean;
}

/** Keys to read from the server into the copy */
export interface PullKeys {
  ns: string;
  keys: readonly string[];
  /** Values may be split into parts (see KvMap.setLarge) */
  large?: boolean;
  /** Combine an unsent local value with the server's, rather than keep it as is */
  merge?: (local: JsonValue, remote: JsonValue) => JsonValue;
}

export interface ReplicaOptions {
  /** The IndexedDB database holding the copy: one per server and user */
  database: string;
  /** Connects to the server, when first needed */
  remote: () => Promise<KvBackend>;
  /**
   * Namespaces never copied in full: keys the copy lacks are asked of the
   * server, rather than taken to be absent
   */
  readThrough?: readonly string[];
  delayMs?: number;
  maxDelayMs?: number;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Every key of a namespace, or those starting with a prefix */
function range(ns: string, prefix = ""): IDBKeyRange {
  return prefix
    ? IDBKeyRange.bound([ns, prefix], [ns, `${prefix}\uffff`])
    : IDBKeyRange.bound([ns], [ns, []]);
}

/** The key a large value's part belongs to, or the key itself */
function baseKey(key: string): string {
  return key.replace(/#\d+$/, "");
}

function partCount(value: JsonValue | undefined): number {
  const parts = (value as { $parts?: unknown } | null | undefined)?.$parts;
  return typeof parts === "number" ? parts : 0;
}

function same(a: JsonValue | undefined, b: JsonValue): boolean {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

export class ReplicaKvBackend implements KvBackend {
  readonly kind = "cvm";

  private readonly options: ReplicaOptions;
  private readonly timer: FlushTimer;
  private readonly writer = Math.random().toString(36).slice(2);
  private lastSeq = 0;
  private retryMs = FIRST_RETRY_MS;
  private database: Promise<IDBDatabase> | undefined;
  /** Bumped when keys are removed, so a read begun before doesn't restore them */
  removals = 0;

  private readonly unsentSignal = createSignal(0);
  private readonly errorSignal = createSignal<string | undefined>();
  /** Changes the server doesn't have yet */
  readonly unsent = this.unsentSignal[0];
  /** Why the last exchange with the server failed, until one succeeds */
  readonly lastError = this.errorSignal[0];

  /** Run after sending, until it succeeds once: reads what changed elsewhere */
  refresh: (() => Promise<void>) | undefined;

  constructor(options: ReplicaOptions) {
    this.options = options;
    this.timer = new FlushTimer(
      () => void this.sync().catch(() => {}),
      options.delayMs ?? REMOTE_WRITE_DELAY_MS,
      options.maxDelayMs ?? REMOTE_WRITE_MAX_DELAY_MS,
    );
  }

  namespace(name: string): ReplicaNamespace {
    return new ReplicaNamespace(
      this,
      name,
      this.options.readThrough?.includes(name) ?? false,
    );
  }

  remote(): Promise<KvBackend> {
    return this.options.remote();
  }

  async close(): Promise<void> {
    this.timer.reset();
    const db = await this.database?.catch(() => undefined);
    db?.close();
    this.database = undefined;
  }

  private open(): Promise<IDBDatabase> {
    this.database ??= new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined")
        throw new Error("IndexedDB is unavailable; data cannot be stored");
      const req = indexedDB.open(this.options.database, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore(KV_STORE, { keyPath: ["ns", "key"] });
        db.createObjectStore(UNSENT_STORE, { keyPath: ["ns", "key"] });
        db.createObjectStore(CLEARS_STORE, { keyPath: "ns" });
        db.createObjectStore(PULLED_STORE, { keyPath: "ns" });
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => (this.database = undefined);
        db.onversionchange = () => {
          db.close();
          this.database = undefined;
        };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    }).catch((error) => {
      this.database = undefined;
      throw error;
    });
    return this.database;
  }

  /** Run one transaction over the whole copy: all of it is applied, or none */
  async transact<T>(
    mode: IDBTransactionMode,
    run: (tx: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    const db = await this.open();
    const tx = db.transaction(ALL_STORES, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(tx.error ?? new Error("Storage transaction was aborted"));
    });
    done.catch(() => {});
    let result: T;
    try {
      result = await run(tx);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // Already finished
      }
      throw error;
    }
    await done;
    return result;
  }

  private revision(): Revision {
    // Later than changes made before a reload, or in another tab
    this.lastSeq = Math.max(this.lastSeq + 1, Date.now() * 1000);
    return { seq: this.lastSeq, writer: this.writer };
  }

  mark(tx: IDBTransaction, ns: string, key: string): void {
    tx.objectStore(UNSENT_STORE).put({
      ns,
      key,
      ...this.revision(),
    } satisfies UnsentRecord);
  }

  markCleared(tx: IDBTransaction, ns: string): void {
    tx.objectStore(CLEARS_STORE).put({
      ns,
      ...this.revision(),
    } satisfies ClearRecord);
  }

  /** Count what is unsent, scheduling a send if a change was just made */
  async changed(schedule = true): Promise<void> {
    if (schedule) this.timer.changed();
    const count = await this.transact(
      "readonly",
      async (tx) =>
        (await request(tx.objectStore(UNSENT_STORE).count())) +
        (await request(tx.objectStore(CLEARS_STORE).count())),
    );
    this.unsentSignal[1](count);
  }

  /** One exchange with the server at a time, across every tab */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const name = `replica:${this.options.database}`;
    const locks = globalThis.navigator?.locks;
    return locks ? (locks.request(name, run) as Promise<T>) : run();
  }

  /**
   * Send every unsent change now, then {@link refresh} if that is still due.
   * Rejects when the server can't be reached; it is tried again later.
   */
  async sync(): Promise<void> {
    this.timer.reset();
    try {
      await this.exclusive(() => this.push());
      const refresh = this.refresh;
      if (refresh) {
        await refresh();
        if (this.refresh === refresh) this.refresh = undefined;
      }
      this.retryMs = FIRST_RETRY_MS;
      this.errorSignal[1](undefined);
    } catch (error) {
      this.errorSignal[1](
        error instanceof Error ? error.message : String(error),
      );
      this.timer.retry(this.retryMs);
      milestone(
        "kv",
        `replica · server unavailable; retrying in ${this.retryMs / 1000}s`,
        "warn",
      );
      this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
      throw error;
    } finally {
      await this.changed(false).catch(() => {});
    }
  }

  private async push(): Promise<void> {
    const [clears, unsent] = await this.transact("readonly", async (tx) => [
      (await request(tx.objectStore(CLEARS_STORE).getAll())) as ClearRecord[],
      (await request(tx.objectStore(UNSENT_STORE).getAll())) as UnsentRecord[],
    ]);
    const names = new Set([...clears, ...unsent].map((record) => record.ns));
    if (!names.size) return;
    const remote = await this.remote();
    for (const clear of clears) {
      await remote.namespace(clear.ns).clear();
      await this.unmark(CLEARS_STORE, [[clear.ns, clear]]);
    }
    for (const name of names) await this.pushNamespace(remote, name);
  }

  private async pushNamespace(remote: KvBackend, name: string): Promise<void> {
    const changes = await this.transact("readonly", async (tx) => {
      // Emptied again meanwhile: that has to be sent before these keys
      if (await request(tx.objectStore(CLEARS_STORE).get(name))) return [];
      const records = (await request(
        tx.objectStore(UNSENT_STORE).getAll(range(name)),
      )) as UnsentRecord[];
      const kv = tx.objectStore(KV_STORE);
      const values = await Promise.all(
        records.map(
          (record) =>
            request(kv.get([name, record.key])) as Promise<
              KvRecord | undefined
            >,
        ),
      );
      return records.map((record, i) => ({ record, value: values[i]?.value }));
    });
    changes.sort((a, b) => a.record.seq - b.record.seq);
    const target = remote.namespace(name);
    const unmark = (batch: typeof changes) =>
      this.unmark(
        UNSENT_STORE,
        batch.map(({ record }) => [[name, record.key], record]),
      );
    // Unmarked as they go, so a failure doesn't send everything again
    for (const batch of chunks(changes.filter((c) => c.value !== undefined))) {
      await target.setMany(batch.map((c) => [c.record.key, c.value!]));
      await unmark(batch);
    }
    for (const batch of chunks(changes.filter((c) => c.value === undefined))) {
      await target.deleteMany(batch.map((c) => c.record.key));
      await unmark(batch);
    }
  }

  /** Drop marks for changes that were sent, unless a newer change replaced them */
  private unmark(
    store: string,
    sent: readonly [IDBValidKey, Revision][],
  ): Promise<void> {
    return this.transact("readwrite", async (tx) => {
      const marks = tx.objectStore(store);
      await Promise.all(
        sent.map(async ([key, revision]) => {
          const now = (await request(marks.get(key))) as Revision | undefined;
          if (now?.seq === revision.seq && now.writer === revision.writer)
            marks.delete(key);
        }),
      );
    });
  }

  /** Whether these namespaces' startup keys were ever read from the server */
  async hasPulled(
    names: readonly string[],
    what: "startup" | "full",
  ): Promise<boolean> {
    return this.transact("readonly", async (tx) => {
      const pulled = (await Promise.all(
        names.map((name) => request(tx.objectStore(PULLED_STORE).get(name))),
      )) as (PulledRecord | undefined)[];
      return pulled.every((record) => record?.[what] || record?.full);
    });
  }

  private async markPulled(
    tx: IDBTransaction,
    ns: string,
    what: "startup" | "full",
  ): Promise<void> {
    const store = tx.objectStore(PULLED_STORE);
    const record = (await request(store.get(ns))) as PulledRecord | undefined;
    store.put({ ...record, ns, [what]: true } satisfies PulledRecord);
  }

  /**
   * Read chosen keys from the server into the copy, keeping unsent changes.
   * `beforeApply` runs once the server has answered, to save changes still
   * only in memory, so they count as unsent.
   */
  async pullKeys(
    requests: readonly PullKeys[],
    beforeApply?: () => Promise<void>,
  ): Promise<void> {
    await this.exclusive(async () => {
      const remote = await this.remote();
      const answers = await Promise.all(
        requests.map(async ({ ns, keys, large }) => {
          const source = remote.namespace(ns);
          const values = await source.getMany(keys);
          const partKeys = large
            ? keys.flatMap((key, i) =>
                Array.from(
                  { length: partCount(values[i]) },
                  (_, part) => `${key}#${part}`,
                ),
              )
            : [];
          const parts = partKeys.length ? await source.getMany(partKeys) : [];
          return {
            values,
            parts: new Map(partKeys.map((key, i) => [key, parts[i]])),
          };
        }),
      );
      await beforeApply?.();
      await this.transact("readwrite", async (tx) => {
        for (const [i, { ns, keys, merge }] of requests.entries()) {
          const { values, parts } = answers[i];
          const kv = tx.objectStore(KV_STORE);
          const cleared = await request(tx.objectStore(CLEARS_STORE).get(ns));
          const dirty = await this.unsentBases(tx, ns);
          for (const [k, key] of keys.entries()) {
            const value = values[k];
            if (cleared) continue;
            if (dirty.has(key)) {
              const local = (await request(kv.get([ns, key]))) as
                KvRecord | undefined;
              if (!merge || !local || value === undefined) continue;
              const merged = merge(local.value, value);
              if (same(local.value, merged)) continue;
              kv.put({ ns, key, value: merged } satisfies KvRecord);
              this.mark(tx, ns, key);
              continue;
            }
            const own = Array.from(
              { length: partCount(value) },
              (_, part) => `${key}#${part}`,
            ).filter((part) => parts.has(part));
            // Another device is halfway through writing it: keep what we have
            if (own.some((part) => parts.get(part) === undefined)) continue;
            kv.delete(range(ns, `${key}#`));
            if (value === undefined) kv.delete([ns, key]);
            else kv.put({ ns, key, value } satisfies KvRecord);
            for (const part of own)
              kv.put({ ns, key: part, value: parts.get(part)! });
          }
          await this.markPulled(tx, ns, "startup");
        }
      });
    });
  }

  /**
   * Make the copy of whole namespaces match the server, keeping unsent
   * changes. Once `signal` aborts, late answers are dropped.
   */
  async pullAll(names: readonly string[], signal?: AbortSignal): Promise<void> {
    await this.exclusive(async () => {
      signal?.throwIfAborted();
      const remote = await this.remote();
      await Promise.all(
        names.map(async (ns) => {
          const entries: [string, JsonValue][] = [];
          for await (const entry of remote.namespace(ns).entries()) {
            signal?.throwIfAborted();
            entries.push(entry);
          }
          signal?.throwIfAborted();
          await this.transact("readwrite", async (tx) => {
            await this.markPulled(tx, ns, "full");
            if (await request(tx.objectStore(CLEARS_STORE).get(ns))) return;
            const kv = tx.objectStore(KV_STORE);
            const dirty = await this.unsentBases(tx, ns);
            const held = (await request(kv.getAllKeys(range(ns)))) as [
              string,
              string,
            ][];
            for (const id of held)
              if (!dirty.has(baseKey(id[1]))) kv.delete(id);
            for (const [key, value] of entries)
              if (!dirty.has(baseKey(key)))
                kv.put({ ns, key, value } satisfies KvRecord);
          });
        }),
      );
    });
  }

  /** Keys with unsent changes, a large value's parts counting as its key */
  private async unsentBases(
    tx: IDBTransaction,
    ns: string,
  ): Promise<Set<string>> {
    const ids = (await request(
      tx.objectStore(UNSENT_STORE).getAllKeys(range(ns)),
    )) as [string, string][];
    return new Set(ids.map(([, key]) => baseKey(key)));
  }
}

/** One namespace of the copy */
class ReplicaNamespace implements KvNamespace {
  private readonly replica: ReplicaKvBackend;
  private readonly ns: string;
  private readonly readThrough: boolean;

  constructor(replica: ReplicaKvBackend, ns: string, readThrough: boolean) {
    this.replica = replica;
    this.ns = ns;
    this.readThrough = readThrough;
  }

  async *entries(): AsyncIterable<[string, JsonValue]> {
    // The copy only holds the keys looked up so far
    if (this.readThrough) await this.replica.pullAll([this.ns]);
    const records = await kvBatch("local", this.ns, "scan", () =>
      this.replica.transact(
        "readonly",
        (tx) =>
          request(tx.objectStore(KV_STORE).getAll(range(this.ns))) as Promise<
            KvRecord[]
          >,
      ),
    );
    for (const { key, value } of records) yield [key, value];
  }

  async getCached(keys: readonly string[]): Promise<KvCached[]> {
    return kvBatch("local", this.ns, `get ${keys.length} keys`, () =>
      this.replica.transact("readonly", async (tx) => {
        const kv = tx.objectStore(KV_STORE);
        const unsent = tx.objectStore(UNSENT_STORE);
        const cleared = await request(
          tx.objectStore(CLEARS_STORE).get(this.ns),
        );
        return Promise.all(
          keys.map(async (key): Promise<KvCached> => {
            const id = [this.ns, key];
            const [record, removed] = await Promise.all([
              request(kv.get(id)) as Promise<KvRecord | undefined>,
              request(unsent.getKey(id)),
            ]);
            if (record) return { known: true, value: record.value };
            return { known: !this.readThrough || !!cleared || !!removed };
          }),
        );
      }),
    );
  }

  async getMany(keys: readonly string[]): Promise<(JsonValue | undefined)[]> {
    if (!keys.length) return [];
    const removals = this.replica.removals;
    const cached = await this.getCached(keys);
    const missing = keys.filter((_, i) => !cached[i].known);
    if (!missing.length) return cached.map((c) => c.value);

    const remote = (await this.replica.remote()).namespace(this.ns);
    const values = await remote.getMany(missing);
    const found = new Map(missing.map((key, i) => [key, values[i]]));
    await this.replica.transact("readwrite", async (tx) => {
      // Something was removed since: the answers may be from before that
      if (removals !== this.replica.removals) return;
      const kv = tx.objectStore(KV_STORE);
      for (const [key, value] of found)
        if (value !== undefined && !(await request(kv.getKey([this.ns, key]))))
          kv.put({ ns: this.ns, key, value } satisfies KvRecord);
    });
    return keys.map((key, i) =>
      cached[i].known ? cached[i].value : found.get(key),
    );
  }

  async hasEntries(): Promise<boolean> {
    const count = await this.replica.transact("readonly", (tx) =>
      request(tx.objectStore(KV_STORE).count(range(this.ns))),
    );
    return count > 0;
  }

  async setMany(
    entries: readonly (readonly [string, JsonValue])[],
  ): Promise<void> {
    if (!entries.length) return;
    const changed = await kvBatch(
      "local",
      this.ns,
      `set ${entries.length} keys`,
      () =>
        this.replica.transact("readwrite", async (tx) => {
          const kv = tx.objectStore(KV_STORE);
          let changed = false;
          for (const [key, value] of entries) {
            const held = (await request(kv.get([this.ns, key]))) as
              KvRecord | undefined;
            // Saving what is already there gives the server nothing new
            if (same(held?.value, value)) continue;
            kv.put({ ns: this.ns, key, value } satisfies KvRecord);
            this.replica.mark(tx, this.ns, key);
            changed = true;
          }
          return changed;
        }),
    );
    if (changed) await this.replica.changed();
  }

  async deleteMany(keys: readonly string[]): Promise<void> {
    if (!keys.length) return;
    this.replica.removals++;
    await kvBatch("local", this.ns, `delete ${keys.length} keys`, () =>
      this.replica.transact("readwrite", async (tx) => {
        for (const key of keys) {
          tx.objectStore(KV_STORE).delete([this.ns, key]);
          this.replica.mark(tx, this.ns, key);
        }
      }),
    );
    await this.replica.changed();
  }

  async clear(): Promise<void> {
    this.replica.removals++;
    await kvBatch("local", this.ns, "clear", () =>
      this.replica.transact("readwrite", async (tx) => {
        tx.objectStore(KV_STORE).delete(range(this.ns));
        tx.objectStore(UNSENT_STORE).delete(range(this.ns));
        this.replica.markCleared(tx, this.ns);
      }),
    );
    await this.replica.changed();
  }
}

/** Delete a copy, along with anything in it that was never sent */
export async function deleteReplica(database: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  await request(indexedDB.deleteDatabase(database));
}
