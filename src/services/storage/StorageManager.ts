import { createSignal } from "solid-js";
import { registerStatus } from "../Diagnostics";
import type { KvBackend } from "./KvBackend";
import { KvMap } from "./KvMap";
import { KvLoader } from "./KvLoader";
import {
  LOCAL_WRITE_DELAY_MS,
  LOCAL_WRITE_MAX_DELAY_MS,
  REMOTE_WRITE_DELAY_MS,
  REMOTE_WRITE_MAX_DELAY_MS,
} from "./KvWriter";
import { LocalKvBackend } from "./LocalKvBackend";
import { STARTUP_KEYS, SYNC_CONFIG_KEY } from "./Keys";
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
  { state: "loading" } | { state: "ready" } | { state: "error"; error: string };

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
let backend: Promise<KvBackend> | undefined;

function openBackend(): Promise<KvBackend> {
  backend ??= (async (): Promise<KvBackend> => {
    if (active.type === "local") return new LocalKvBackend();
    const { CvmKvBackend } = await cvm();
    const remote = await CvmKvBackend.connect(active);
    // Keep the token the server issued, so the next load needs no signature
    if (remote.session.token !== active.token) {
      active.token = remote.session.token;
      saveBackendConfig(active);
    }
    return remote;
  })().catch((error) => {
    backend = undefined;
    throw error;
  });
  return backend;
}

const isRemote = active.type === "cvm";
const writeOptions = {
  delayMs: isRemote ? REMOTE_WRITE_DELAY_MS : LOCAL_WRITE_DELAY_MS,
  maxDelayMs: isRemote ? REMOTE_WRITE_MAX_DELAY_MS : LOCAL_WRITE_MAX_DELAY_MS,
};

function namespaceOf(group: StorageGroup) {
  const name = namespaceFor(group, overridesOf(active));
  return async () => (await openBackend()).namespace(name);
}

const MAP_GROUPS = STORAGE_GROUPS.filter(
  (group): group is MapGroup => group !== "pins",
);

const maps = Object.fromEntries(
  MAP_GROUPS.map((group) => [
    group,
    new KvMap(
      namespaceFor(group, overridesOf(active)),
      namespaceOf(group),
      writeOptions,
    ),
  ]),
) as Record<MapGroup, KvMap>;

const pins = new KvLoader(
  namespaceFor("pins", overridesOf(active)),
  namespaceOf("pins"),
  {
    ...writeOptions,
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

/** Read whole groups into memory, once; for data used in full, like Sync's */
export async function loadStorageGroups(groups: MapGroup[]): Promise<void> {
  await initStorage();
  await Promise.all(groups.map((group) => maps[group].ensureLoaded()));
}

const [status, setStatus] = createSignal<StorageStatus>({ state: "loading" });
export const storageStatus = status;

/** The kind of backend this page uses */
export function activeBackendKind(): "local" | "cvm" {
  return active.type;
}

/** Changes waiting to be written, across every group */
export function pendingWrites(): number {
  return writers().reduce((n, w) => n + w.pendingWrites(), 0);
}

/** The first group whose last write failed, and why */
export function storageWriteError(): string | undefined {
  for (const writer of writers()) {
    const error = writer.lastError();
    if (error) return `${writer.name}: ${error}`;
  }
  return undefined;
}

/** Write every queued change now */
export async function flushStorage(): Promise<void> {
  await Promise.all(writers().map((w) => w.flush()));
}

let initialized: Promise<void> | undefined;

/**
 * Connect to the backend and load every group into memory. Resolves once;
 * a failure can be retried by calling again.
 */
export function initStorage(): Promise<void> {
  initialized ??= (async () => {
    setStatus({ state: "loading" });
    await openBackend();
    await Promise.all([
      maps.settings.loadKeys(STARTUP_KEYS.settings),
      maps.history.loadKeys(STARTUP_KEYS.history),
      maps.sync.loadKeys([SYNC_CONFIG_KEY], true),
    ]);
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
      const flush = () => void flushStorage().catch(() => {});
      window.addEventListener("pagehide", flush);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") flush();
      });
    }
    setStatus({ state: "ready" });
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
    await flushStorage();
    await copyStorage(
      { backend: new LocalKvBackend() },
      { backend: remote, namespaces: clean },
      copy,
      onProgress,
    );
  }
  saveBackendConfig({ type: "cvm", namespaces: clean, ...remote.session });
  await remote.close().catch(() => {});
  globalThis.sessionStorage?.removeItem(LOCAL_THIS_SESSION_KEY);
  location.reload();
}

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
  if (options.copy || options.logout) {
    const remote =
      active.type === "cvm"
        ? ((await openBackend()) as CvmKvBackend)
        : await (await cvm()).CvmKvBackend.connect(config);
    if (options.copy) {
      if (active.type === "cvm") await flushStorage();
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
