import { createSignal } from "solid-js";
import { registerStatus } from "../Diagnostics";
import type { KvBackend } from "./KvBackend";
import { KvMap } from "./KvMap";
import { KvLoader } from "./KvLoader";
import { LocalKvBackend } from "./LocalKvBackend";
import {
  deleteReplica,
  ReplicaKvBackend,
  type PullKeys,
} from "./ReplicaKvBackend";
import { HISTORY_QUERIES_KEY, STARTUP_KEYS, SYNC_CONFIG_KEY } from "./Keys";
import { mergeHistory } from "./MergeHistory";
import type { CvmIdentity, CvmKvBackend, CvmSession } from "./CvmKvBackend";
import {
  cleanOverrides,
  namespaceFor,
  STORAGE_GROUPS,
  type MapGroup,
  type NamespaceOverrides,
  type StorageGroup,
} from "./Namespaces";
import {
  finishLegacyMigration,
  LEGACY_MIGRATED_FLAG,
  migrateLegacyStorage,
} from "./LegacyMigration";

/**
 * Where the app's portable data lives: IndexedDB in this browser, or a remote
 * CVM KV server. The choice (and the remote's login) is kept in localStorage.
 *
 * With a remote, the app reads and writes a copy of its data in this browser
 * ({@link ReplicaKvBackend}), and changes are sent to the server in the
 * background. Only the first start with a server waits for it; later ones use
 * the copy at once, then read the startup keys again.
 *
 * Nothing scans a namespace before the app renders: the settings, history and
 * sync config are read by key, one batched read per group. The rest of the
 * sync data is read in full only once Sync is used ({@link loadStorageGroups}),
 * and pins, which grow with every media URL trusted, are read a key at a time
 * through a batching, caching {@link KvLoader}. Writes are debounced per group
 * and sent in batches.
 */

/** The CVM KV client, loaded only when a remote is used */
const cvm = () => import("./CvmKvBackend");

const BACKEND_KEY = "storage-backend";
/** sessionStorage flag: the remote couldn't be reached, use local data until the tab closes */
const LOCAL_THIS_SESSION_KEY = "storage-local-this-session";

export type BackendConfig =
  | { type: "local" }
  | ({ type: "cvm"; namespaces: NamespaceOverrides } & CvmSession);

export type StorageStatus =
  | { state: "loading" }
  /** Waiting for the server, which this browser has no copy of yet */
  | { state: "connecting" }
  | { state: "ready" }
  | { state: "error"; error: string };

function localStore(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

function isCvmConfig(value: unknown): value is BackendConfig & { type: "cvm" } {
  const v = value as Partial<CvmSession> & { type?: unknown };
  return (
    v?.type === "cvm" &&
    typeof v.pubkey === "string" &&
    Array.isArray(v.relays) &&
    typeof v.userPubkey === "string"
  );
}

/** The saved backend choice */
export function loadBackendConfig(): BackendConfig {
  try {
    const stored = JSON.parse(localStore()?.getItem(BACKEND_KEY) ?? "null");
    if (isCvmConfig(stored))
      return { ...stored, namespaces: stored.namespaces ?? {} };
  } catch {
    // Unreadable: fall back to local
  }
  return { type: "local" };
}

function saveBackendConfig(config: BackendConfig): void {
  const storage = localStore();
  if (!storage) throw new Error("localStorage is unavailable");
  if (config.type === "local") storage.removeItem(BACKEND_KEY);
  else storage.setItem(BACKEND_KEY, JSON.stringify(config));
}

/** Whether the remote is configured but skipped for this tab */
export function isUsingLocalThisSession(): boolean {
  try {
    return (
      loadBackendConfig().type === "cvm" &&
      globalThis.sessionStorage?.getItem(LOCAL_THIS_SESSION_KEY) === "1"
    );
  } catch {
    return false;
  }
}

/** The backend this page uses: the saved one, unless skipped for this session */
function effectiveConfig(): BackendConfig {
  return isUsingLocalThisSession() ? { type: "local" } : loadBackendConfig();
}

function overridesOf(config: BackendConfig): NamespaceOverrides {
  return config.type === "cvm" ? config.namespaces : {};
}

const active = effectiveConfig();
let remoteBackend: Promise<CvmKvBackend> | undefined;

/** Connect to the remote this page uses, once */
function openRemote(): Promise<CvmKvBackend> {
  remoteBackend ??= (async () => {
    if (active.type === "local") throw new Error("No storage server is in use");
    const { CvmKvBackend } = await cvm();
    const remote = await CvmKvBackend.connect(active);
    // Keep the token the server issued, so the next load needs no signature
    if (remote.session.token !== active.token) {
      active.token = remote.session.token;
      saveBackendConfig(active);
    }
    return remote;
  })().catch((error) => {
    remoteBackend = undefined;
    throw error;
  });
  return remoteBackend;
}

const isRemote = active.type === "cvm";

/** The database holding the copy of a user's data on a server */
function replicaDatabase(session: CvmSession): string {
  return `backyard-explorer-replica:${session.pubkey}:${session.userPubkey}`;
}

const replica =
  active.type === "cvm"
    ? new ReplicaKvBackend({
        database: replicaDatabase(active),
        remote: openRemote,
        readThrough: [namespaceFor("pins", active.namespaces)],
      })
    : undefined;
const backend: KvBackend = replica ?? new LocalKvBackend();

function namespaceOf(group: StorageGroup) {
  const name = namespaceFor(group, overridesOf(active));
  return async () => backend.namespace(name);
}

const MAP_GROUPS = STORAGE_GROUPS.filter(
  (group): group is MapGroup => group !== "pins",
);

const maps = Object.fromEntries(
  MAP_GROUPS.map((group) => [
    group,
    new KvMap(namespaceFor(group, overridesOf(active)), namespaceOf(group)),
  ]),
) as Record<MapGroup, KvMap>;

const pins = new KvLoader(
  namespaceFor("pins", overridesOf(active)),
  namespaceOf("pins"),
  {
    // IndexedDB answers at once; a remote read is worth waiting a moment for
    // more keys to ask about in the same request
    batchDelayMs: isRemote ? 50 : 5,
  },
);

/** Everything that queues writes */
const writers = (): (KvMap | KvLoader)[] => [
  ...MAP_GROUPS.map((g) => maps[g]),
  pins,
];

registerStatus(() =>
  replica && (replica.unsent() || replica.lastError())
    ? [
        {
          process: "storage replica",
          stage: replica.lastError()
            ? "Waiting to retry the server"
            : "Changes waiting to be sent",
          unsent: replica.unsent(),
        },
      ]
    : [],
);

registerStatus(() =>
  writers().flatMap((group) => {
    const pendingWrites = group.pendingWrites();
    const queuedReads = group === pins ? pins.queuedReads : 0;
    if (!pendingWrites && !queuedReads) return [];
    return [
      {
        process: group.name,
        stage: group.lastError() ? "Write retry pending" : "Pending KV work",
        pendingWrites,
        queuedReads,
      },
    ];
  }),
);

/**
 * The in-memory copy of a namespace group. After {@link initStorage} the
 * settings and history groups and the sync config are in memory; the rest of
 * a group only after {@link loadStorageGroups}.
 */
export function storageMap(group: MapGroup): KvMap {
  return maps[group];
}

/** The pins group, read a key at a time */
export function pinStorage(): KvLoader {
  return pins;
}

/** How long to wait for the server before using the copy of its data */
const PULL_TIMEOUT_MS = 15_000;

/** Bring the copy of whole groups up to date, if the server answers in time */
async function pullGroups(
  from: ReplicaKvBackend,
  groups: MapGroup[],
): Promise<void> {
  const names = groups.map((g) => namespaceFor(g, overridesOf(active)));
  // Without a full copy there is nothing to fall back on
  if (!(await from.hasPulled(names, "full"))) return from.pullAll(names);
  const signal = AbortSignal.timeout(PULL_TIMEOUT_MS);
  const late = new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason)),
  );
  try {
    await Promise.race([from.pullAll(names, signal), late]);
  } catch (error) {
    console.warn("Using this browser's copy of the server's data", error);
  }
}

/** Read whole groups into memory, once; for data used in full, like Sync's */
export async function loadStorageGroups(groups: MapGroup[]): Promise<void> {
  await initStorage();
  const missing = groups.filter((group) => !maps[group].isLoaded());
  if (replica && missing.length) await pullGroups(replica, missing);
  await Promise.all(groups.map((group) => maps[group].ensureLoaded()));
}

const [status, setStatus] = createSignal<StorageStatus>({ state: "loading" });
export const storageStatus = status;

/** The kind of backend this page uses */
export function activeBackendKind(): "local" | "cvm" {
  return active.type;
}

/** Changes waiting to be written, or sent to the server, across every group */
export function pendingWrites(): number {
  return writers().reduce(
    (n, w) => n + w.pendingWrites(),
    replica?.unsent() ?? 0,
  );
}

/** Why the server couldn't be reached last time; changes wait in this browser */
export function storageSyncError(): string | undefined {
  return replica?.lastError();
}

/** The first group whose last write to this browser failed, and why */
export function storageWriteError(): string | undefined {
  for (const writer of writers()) {
    const error = writer.lastError();
    if (error) return `${writer.name}: ${error}`;
  }
  return undefined;
}

/** Write every queued change to this browser now */
export async function flushStorage(): Promise<void> {
  await Promise.all(writers().map((w) => w.flush()));
}

/** Write every queued change now, and send it to the server when there is one */
async function flushToServer(): Promise<void> {
  await flushStorage();
  if (replica?.unsent()) await replica.sync();
}

/** The keys read before the app renders, by group */
const STARTUP_READS: {
  group: MapGroup;
  keys: readonly string[];
  large?: boolean;
  merge?: PullKeys["merge"];
}[] = [
  { group: "settings", keys: STARTUP_KEYS.settings },
  {
    group: "history",
    keys: [HISTORY_QUERIES_KEY],
    // A search from a link is saved before the server has answered
    merge: mergeHistory,
  },
  { group: "sync", keys: [SYNC_CONFIG_KEY], large: true },
];

/** Read the startup keys from the server into the copy */
function pullStartupKeys(from: ReplicaKvBackend): Promise<void> {
  return from.pullKeys(
    STARTUP_READS.map(({ group, ...read }) => ({
      ns: namespaceFor(group, overridesOf(active)),
      ...read,
    })),
    flushStorage,
  );
}

let initialized: Promise<void> | undefined;

/**
 * Connect to the backend and load every group into memory. Resolves once;
 * a failure can be retried by calling again.
 */
export function initStorage(): Promise<void> {
  initialized ??= (async () => {
    setStatus({ state: "loading" });
    let refresh = false;
    if (replica) {
      const names = STARTUP_READS.map(({ group }) =>
        namespaceFor(group, overridesOf(active)),
      );
      refresh = await replica.hasPulled(names, "startup");
      if (!refresh) {
        setStatus({ state: "connecting" });
        await pullStartupKeys(replica);
      }
    }
    await Promise.all(
      STARTUP_READS.map(({ group, keys, large }) =>
        maps[group].loadKeys(keys, large),
      ),
    );
    const storage = localStore();
    if (
      active.type === "local" &&
      storage &&
      !storage.getItem(LEGACY_MIGRATED_FLAG)
    ) {
      // Moving old data in checks what each group holds; IndexedDB is cheap to read
      await Promise.all(MAP_GROUPS.map((g) => maps[g].ensureLoaded()));
      if (migrateLegacyStorage(maps, storage)) {
        await flushStorage();
        finishLegacyMigration(storage);
      }
    }
    if (typeof window !== "undefined") {
      const flush = () => void flushToServer().catch(() => {});
      window.addEventListener("pagehide", flush);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") flush();
      });
    }
    setStatus({ state: "ready" });
    if (replica) {
      // Send what the last visit didn't, then see what other devices changed
      if (refresh)
        replica.refresh = async () => {
          await pullStartupKeys(replica);
          await Promise.all(
            STARTUP_READS.map(({ group, keys, large }) =>
              maps[group].refreshKeys(keys, large),
            ),
          );
        };
      void replica.sync().catch(() => {});
    }
  })().catch((error) => {
    initialized = undefined;
    const message = error instanceof Error ? error.message : String(error);
    setStatus({ state: "error", error: message });
    throw error;
  });
  return initialized;
}

/** Skip the unreachable remote and load this browser's data until the tab closes */
export function useLocalThisSession(): void {
  globalThis.sessionStorage?.setItem(LOCAL_THIS_SESSION_KEY, "1");
  location.reload();
}

/** Try the remote again on the next load */
export function retryRemote(): void {
  globalThis.sessionStorage?.removeItem(LOCAL_THIS_SESSION_KEY);
  location.reload();
}

/** The remote server this page is set up with, when there is one */
export function remoteConfig(): (BackendConfig & { type: "cvm" }) | undefined {
  const config = loadBackendConfig();
  return config.type === "cvm" ? config : undefined;
}

// ---------------------------------------------------------------------------
// Copying between backends

export interface CopyProgress {
  group: StorageGroup;
  /** Entries copied so far, across every group */
  copied: number;
}

export type CopyMode = "merge" | "replace";

/**
 * Copy every group from one backend to another. "replace" clears each target
 * namespace first; "merge" overwrites keys both hold and keeps the rest.
 */
export async function copyStorage(
  from: { backend: KvBackend; namespaces?: NamespaceOverrides },
  to: { backend: KvBackend; namespaces?: NamespaceOverrides },
  mode: CopyMode,
  onProgress?: (progress: CopyProgress) => void,
): Promise<number> {
  let copied = 0;
  for (const group of STORAGE_GROUPS) {
    onProgress?.({ group, copied });
    const source = from.backend.namespace(namespaceFor(group, from.namespaces));
    const target = to.backend.namespace(namespaceFor(group, to.namespaces));
    const entries = [];
    for await (const entry of source.entries()) entries.push(entry);
    if (mode === "replace") await target.clear();
    await target.setMany(entries);
    copied += entries.length;
    onProgress?.({ group, copied });
  }
  return copied;
}

/**
 * Whether a namespace holds anything, from one single-entry read rather than
 * a count of all of it
 */
export function namespaceHasData(
  backend: KvBackend,
  name: string,
): Promise<boolean> {
  return backend.namespace(name).hasEntries();
}

/** Connect and sign in to a server for the setup walkthrough */
export async function connectRemote(
  pubkey: string,
  relays: string[],
  identity: CvmIdentity,
): Promise<CvmKvBackend> {
  const { CvmKvBackend } = await cvm();
  return CvmKvBackend.connect({ pubkey, relays, identity });
}

/**
 * Switch to a signed-in remote, optionally copying this browser's data to it
 * first, then reload into it
 */
export async function activateRemote(
  remote: CvmKvBackend,
  namespaces: NamespaceOverrides,
  copy: CopyMode | null,
  onProgress?: (progress: CopyProgress) => void,
): Promise<void> {
  const clean = cleanOverrides(namespaces);
  if (copy) {
    await flushToServer();
    await copyStorage(
      { backend: new LocalKvBackend() },
      { backend: remote, namespaces: clean },
      copy,
      onProgress,
    );
  }
  // A copy left from using this server before is out of date
  await deleteReplica(replicaDatabase(remote.session));
  saveBackendConfig({ type: "cvm", namespaces: clean, ...remote.session });
  await remote.close().catch(() => {});
  globalThis.sessionStorage?.removeItem(LOCAL_THIS_SESSION_KEY);
  location.reload();
}

/** How long leaving a server waits for the last changes to be sent */
const LEAVE_TIMEOUT_MS = 10_000;

/**
 * Stop using the remote, optionally copying its data into this browser first
 * and ending the login, then reload into local storage. The remote's data is
 * left in place.
 */
export async function deactivateRemote(options: {
  copy: CopyMode | null;
  logout: boolean;
  onProgress?: (progress: CopyProgress) => void;
}): Promise<void> {
  const config = remoteConfig();
  if (!config) return;
  // Changes not sent yet go to the server first. Leaving without copying must
  // work even when the server is gone for good.
  if (replica && options.copy) await flushToServer();
  else if (replica)
    await Promise.race([
      flushToServer().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, LEAVE_TIMEOUT_MS)),
    ]);
  if (options.copy || options.logout) {
    const remote =
      active.type === "cvm"
        ? await openRemote()
        : await (await cvm()).CvmKvBackend.connect(config);
    if (options.copy) {
      await copyStorage(
        { backend: remote, namespaces: config.namespaces },
        { backend: new LocalKvBackend() },
        options.copy,
        options.onProgress,
      );
    }
    if (options.logout) await remote.logout().catch(() => {});
  }
  saveBackendConfig({ type: "local" });
  await replica?.close();
  await deleteReplica(replicaDatabase(config));
  globalThis.sessionStorage?.removeItem(LOCAL_THIS_SESSION_KEY);
  location.reload();
}

/** Change the remote's namespace overrides, then reload to use them */
export async function updateNamespaces(
  namespaces: NamespaceOverrides,
): Promise<void> {
  const config = remoteConfig();
  if (!config) return;
  const clean = cleanOverrides(namespaces);
  if (active.type === "cvm") await flushStorage();
  saveBackendConfig({ ...config, namespaces: clean });
  location.reload();
}
