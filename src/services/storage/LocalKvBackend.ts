import { type JsonValue, type KvBackend, type KvNamespace } from "./KvBackend";
import { kvBatch } from "./KvDiagnostics";
import { hashPinUrl } from "../PinUrls";
import { DEFAULT_NAMESPACES } from "./Namespaces";

/**
 * The app's portable data in this browser: one IndexedDB object store keyed by
 * [namespace, key], so it holds exactly what a CVM KV server would.
 */

const DB_NAME = "backyard-explorer";
/**
 * 2: blob-pins records are { urlHash, sha256 }
 * 3: a single "kv" store replaces blob-pins
 */
const DB_VERSION = 3;
const KV_STORE = "kv";
const LEGACY_PINS_STORE = "blob-pins";
const HEX64 = /^[0-9a-f]{64}$/i;

interface KvRecord {
  ns: string;
  key: string;
  value: JsonValue;
}

let database: Promise<IDBDatabase> | undefined;

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Move pins from the blob-pins store (version 1 or 2 records) into the kv store */
function migratePins(tx: IDBTransaction, kv: IDBObjectStore): void {
  const read = tx.objectStore(LEGACY_PINS_STORE).getAll();
  read.onsuccess = () => {
    const ns = DEFAULT_NAMESPACES.pins;
    for (const record of read.result as {
      url?: string;
      urlHash?: string;
      sha256?: string;
    }[]) {
      const urlHash = record.urlHash ?? (record.url && hashPinUrl(record.url));
      if (urlHash && record.sha256 && HEX64.test(urlHash))
        kv.put({
          ns,
          key: urlHash.toLowerCase(),
          value: record.sha256.toLowerCase(),
        });
    }
    tx.db.deleteObjectStore(LEGACY_PINS_STORE);
  };
}

export function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined")
      throw new Error("IndexedDB is unavailable; data cannot be stored");
    let blocked = false;
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const tx = req.transaction!;
      const kv = db.objectStoreNames.contains(KV_STORE)
        ? tx.objectStore(KV_STORE)
        : db.createObjectStore(KV_STORE, { keyPath: ["ns", "key"] });
      if (db.objectStoreNames.contains(LEGACY_PINS_STORE)) migratePins(tx, kv);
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

/** Run writes in one transaction, rolling all of them back if any fails */
async function write(run: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(KV_STORE, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(tx.error ?? new Error("Storage transaction was aborted"));
    try {
      run(tx.objectStore(KV_STORE));
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

/** Every key of a namespace: [ns] sorts before [ns, key], and arrays after strings */
function range(ns: string): IDBKeyRange {
  return IDBKeyRange.bound([ns], [ns, []]);
}

class LocalNamespace implements KvNamespace {
  private readonly ns: string;

  constructor(ns: string) {
    this.ns = ns;
  }

  async *entries(): AsyncIterable<[string, JsonValue]> {
    const records = await kvBatch("local", this.ns, "scan", async () => {
      const db = await openDatabase();
      return request<KvRecord[]>(
        db.transaction(KV_STORE).objectStore(KV_STORE).getAll(range(this.ns)),
      );
    });
    for (const record of records) yield [record.key, record.value];
  }

  async getMany(keys: readonly string[]) {
    if (!keys.length) return [];
    return kvBatch("local", this.ns, `get ${keys.length} keys`, async () => {
      const db = await openDatabase();
      const store = db.transaction(KV_STORE).objectStore(KV_STORE);
      const records = await Promise.all(
        keys.map((key) =>
          request<KvRecord | undefined>(store.get([this.ns, key])),
        ),
      );
      return records.map((record) => record?.value);
    });
  }

  async hasEntries() {
    const db = await openDatabase();
    const count = await request(
      db.transaction(KV_STORE).objectStore(KV_STORE).count(range(this.ns)),
    );
    return count > 0;
  }

  async setMany(entries: readonly (readonly [string, JsonValue])[]) {
    if (!entries.length) return;
    // IndexedDB has no batch limit, but one transaction keeps the write atomic
    await kvBatch("local", this.ns, `set ${entries.length} keys`, () =>
      write((store) => {
        for (const [key, value] of entries)
          store.put({ ns: this.ns, key, value } satisfies KvRecord);
      }),
    );
  }

  async deleteMany(keys: readonly string[]) {
    if (!keys.length) return;
    await kvBatch("local", this.ns, `delete ${keys.length} keys`, () =>
      write((store) => {
        for (const key of keys) store.delete([this.ns, key]);
      }),
    );
  }

  async clear() {
    await kvBatch("local", this.ns, "clear", () =>
      write((store) => store.delete(range(this.ns))),
    );
  }
}

export class LocalKvBackend implements KvBackend {
  readonly kind = "local";

  namespace(name: string): KvNamespace {
    return new LocalNamespace(name);
  }

  async close() {}
}

/** Write many entries across namespaces in one transaction */
export async function writeLocalEntries(
  entries: { ns: string; key: string; value: JsonValue }[],
): Promise<void> {
  if (!entries.length) return;
  await write((store) => {
    for (const record of entries) store.put(record satisfies KvRecord);
  });
}
