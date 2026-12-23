import {
  createEffect,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  type JSX,
} from "solid-js";
import { createStore, unwrap } from "solid-js/store";
import { npubEncode, relaySet } from "applesauce-core/helpers";
import { parseCvmServer } from "../../services/CvmServer";
import { Field, SettingsGroup, ToggleField } from "./SettingsFields";
import { ServerListInput } from "./ServerInputs";
import type {
  CvmIdentity,
  CvmKvBackend,
} from "../../services/storage/CvmKvBackend";
import {
  appNpub,
  appNsec,
  getOrCreateAppKey,
  importAppKey,
  regenerateAppKey,
} from "../../services/storage/AppKey";
import {
  cleanOverrides,
  DEFAULT_NAMESPACES,
  GROUP_DESCRIPTIONS,
  namespaceFor,
  STORAGE_GROUPS,
  type NamespaceOverrides,
  type StorageGroup,
} from "../../services/storage/Namespaces";
import {
  activateRemote,
  connectRemote,
  deactivateRemote,
  isUsingLocalThisSession,
  namespaceHasData,
  pendingWrites,
  remoteConfig,
  retryRemote,
  storageSyncError,
  storageWriteError,
  updateNamespaces,
  type CopyMode,
  type CopyProgress,
} from "../../services/storage/StorageManager";

/** Matches CvmKvBackend's DEFAULT_CVM_RELAYS, without loading the CVM client */
const DEFAULT_RELAYS = ["wss://relay.contextvm.org/"];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function short(hex: string): string {
  return `${hex.slice(0, 8)}…${hex.slice(-8)}`;
}

/**
 * Settings hides window.nostr.js's floating widget; show it while signing in,
 * so a signer can be connected or asked to sign
 */
async function withSignerWidget<T>(run: () => Promise<T>): Promise<T> {
  const widgets = [...document.body.children].filter(
    (el): el is HTMLElement => el instanceof HTMLElement && !!el.shadowRoot,
  );
  const previous = widgets.map((el) => el.style.visibility);
  widgets.forEach((el) => (el.style.visibility = ""));
  try {
    return await run();
  } finally {
    widgets.forEach((el, i) => (el.style.visibility = previous[i]));
  }
}

function progressText(progress: CopyProgress | undefined): string {
  return progress
    ? `Copying ${progress.group}… ${progress.copied} entries so far`
    : "";
}

function CopyModeChoice(props: {
  mode: CopyMode;
  onChange: (mode: CopyMode) => void;
  target: string;
}) {
  const option = (mode: CopyMode, label: string, hint: string) => (
    <label class="flex cursor-pointer items-start gap-3">
      <input
        type="radio"
        class="radio mt-0.5"
        checked={props.mode === mode}
        onChange={() => props.onChange(mode)}
      />
      <span class="space-y-1">
        <span class="block font-semibold">{label}</span>
        <span class="block text-sm text-base-content/60">{hint}</span>
      </span>
    </label>
  );
  return (
    <div class="space-y-3" role="radiogroup">
      {option(
        "merge",
        "Merge",
        `Keep what ${props.target} already holds; copied entries replace ones with the same key.`,
      )}
      {option(
        "replace",
        "Replace",
        `Erase each namespace on ${props.target} first, so it ends up exactly like the source.`,
      )}
    </div>
  );
}

/**
 * The namespace settings, folded away since the defaults suit most people.
 * Starts open when some are already changed, and errors show even when closed.
 */
function NamespacesPanel(props: {
  description: string;
  open?: boolean;
  error?: string;
  children: JSX.Element;
}) {
  return (
    <section class="space-y-3 py-8">
      <details
        class="collapse collapse-arrow border border-base-300 bg-base-100"
        open={props.open}
      >
        <summary class="collapse-title font-semibold">
          Advanced: namespaces
        </summary>
        <div class="collapse-content space-y-5">
          <p class="text-sm text-base-content/70">{props.description}</p>
          {props.children}
        </div>
      </details>
      <Show when={props.error}>
        {(text) => <ErrorText>{text()}</ErrorText>}
      </Show>
    </section>
  );
}

/** Namespace names per group, the defaults shown as placeholders */
function NamespaceFields(props: {
  overrides: NamespaceOverrides;
  onChange: (group: StorageGroup, value: string) => void;
}) {
  return (
    <div class="space-y-4">
      <For each={STORAGE_GROUPS}>
        {(group) => (
          <Field label={group} optional hint={GROUP_DESCRIPTIONS[group]}>
            <input
              type="text"
              class="input input-bordered w-full font-mono"
              placeholder={DEFAULT_NAMESPACES[group]}
              value={props.overrides[group] ?? ""}
              onInput={(e) => props.onChange(group, e.currentTarget.value)}
            />
          </Field>
        )}
      </For>
    </div>
  );
}

function ErrorText(props: { children: JSX.Element }) {
  return (
    <p class="text-sm text-error break-words" role="alert">
      {props.children}
    </p>
  );
}

/** A titled row of read-only content and buttons (not a <label>, which would capture the buttons) */
function InfoRow(props: {
  title: string;
  hint: string;
  children: JSX.Element;
}) {
  return (
    <div class="space-y-2">
      <div class="font-semibold">{props.title}</div>
      <div class="flex flex-wrap items-center gap-2">{props.children}</div>
      <div class="text-sm text-base-content/60">{props.hint}</div>
    </div>
  );
}

/** A button that copies text and says so */
function CopyButton(props: { text: string; label: string }) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const copy = async () => {
    await navigator.clipboard.writeText(props.text);
    setCopied(true);
    clearTimeout(timer);
    timer = setTimeout(() => setCopied(false), 2000);
  };
  return (
    <button type="button" class="btn" onClick={copy}>
      {copied() ? "Copied" : props.label}
    </button>
  );
}

/**
 * The key the app keeps in this browser: its npub to allow on the server,
 * its nsec to back up, and (unless locked) replacing it
 */
function AppKeyPanel(props: { locked?: boolean }) {
  const [key, setKey] = createSignal(getOrCreateAppKey());
  const [reveal, setReveal] = createSignal(false);
  const [importing, setImporting] = createSignal("");
  const [error, setError] = createSignal<string>();

  const useExisting = () => {
    try {
      setKey(importAppKey(importing()));
      setImporting("");
      setError(undefined);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const regenerate = () => {
    if (
      !confirm(
        "Replace this app's key? Data stored under the old key can only be reached with it, so back up its nsec first.",
      )
    )
      return;
    setKey(regenerateAppKey());
    setReveal(false);
  };

  return (
    <div class="space-y-4 rounded-box border border-base-300 p-4">
      <InfoRow
        title="This app's npub"
        hint="The server's operator must allow this npub (ALLOW_PUBKEYS) before it can sign in."
      >
        <span class="min-w-0 flex-1 font-mono break-all">{appNpub(key())}</span>
        <CopyButton text={appNpub(key())} label="Copy npub" />
      </InfoRow>
      <InfoRow
        title="Secret key"
        hint="Kept only in this browser. Back it up, or paste it into another browser to reach the same data there."
      >
        <Show
          when={reveal()}
          fallback={
            <button type="button" class="btn" onClick={() => setReveal(true)}>
              Show nsec
            </button>
          }
        >
          <span class="min-w-0 flex-1 font-mono break-all">
            {appNsec(key())}
          </span>
          <CopyButton text={appNsec(key())} label="Copy nsec" />
          <button type="button" class="btn" onClick={() => setReveal(false)}>
            Hide
          </button>
        </Show>
      </InfoRow>
      <Show when={!props.locked}>
        <Field label="Use an existing key" optional>
          <div class="flex flex-wrap gap-2">
            <input
              type="password"
              class="input input-bordered min-w-0 flex-1 font-mono"
              placeholder="nsec1…"
              autocomplete="off"
              value={importing()}
              onInput={(e) => setImporting(e.currentTarget.value)}
              onKeyDown={(e) => e.key === "Enter" && useExisting()}
            />
            <button
              type="button"
              class="btn"
              disabled={!importing().trim()}
              onClick={useExisting}
            >
              Use this key
            </button>
          </div>
        </Field>
        <Show when={error()}>{(text) => <ErrorText>{text()}</ErrorText>}</Show>
        <button type="button" class="btn" onClick={regenerate}>
          Generate a new key
        </button>
      </Show>
    </div>
  );
}

function IdentityChoice(props: {
  identity: CvmIdentity;
  onChange: (identity: CvmIdentity) => void;
  disabled?: boolean;
}) {
  const option = (identity: CvmIdentity, label: string, hint: string) => (
    <label class="flex cursor-pointer items-start gap-3">
      <input
        type="radio"
        class="radio mt-0.5"
        checked={props.identity === identity}
        disabled={props.disabled}
        onChange={() => props.onChange(identity)}
      />
      <span class="space-y-1">
        <span class="block font-semibold">{label}</span>
        <span class="block text-sm text-base-content/60">{hint}</span>
      </span>
    </label>
  );
  return (
    <div class="space-y-3" role="radiogroup" aria-label="Sign in with">
      {option(
        "signer",
        "Your Nostr signer",
        "Your own key signs one login event, never published. Every app you sign in to with it can share the data.",
      )}
      {option(
        "app",
        "A key kept by this app",
        "The app generates its own npub and keeps its nsec in this browser, so no signer is needed and the data belongs to this app's key alone.",
      )}
    </div>
  );
}

/** Connect to a server, sign in, choose namespaces and copy local data to it */
function RemoteSetup() {
  const [server, setServer] = createSignal("");
  const [relays, setRelays] = createSignal<string[]>([]);
  const [found, setFound] = createSignal<string[]>();
  const [finding, setFinding] = createSignal(false);
  const [connecting, setConnecting] = createSignal(false);
  const [remote, setRemote] = createSignal<CvmKvBackend>();
  const [identity, setIdentity] = createSignal<CvmIdentity>("signer");
  const [error, setError] = createSignal<string>();
  const [overrides, setOverrides] = createStore<NamespaceOverrides>({});
  const [namespaceError, setNamespaceError] = createSignal<string>();
  /** The groups whose chosen namespace already holds data on the server */
  const [existing, setExisting] = createSignal<StorageGroup[]>();
  const [copy, setCopy] = createSignal(true);
  const [mode, setMode] = createSignal<CopyMode>("merge");
  const [busy, setBusy] = createSignal(false);
  const [progress, setProgress] = createSignal<CopyProgress>();

  const usedRelays = () => (relays().length ? relays() : DEFAULT_RELAYS);

  /** Take a server address, and the relays it names when it is an nprofile */
  const enterServer = (value: string) => {
    setServer(value);
    const hinted = parseCvmServer(value)?.relays;
    if (hinted?.length) setRelays(hinted);
  };

  onCleanup(() => {
    // Leaving settings without switching drops the trial connection
    if (!busy()) void remote()?.close();
  });

  const find = async () => {
    setFinding(true);
    setError(undefined);
    try {
      setFound(
        await (
          await import("../../services/storage/CvmKvBackend")
        ).discoverCvmServers(usedRelays()),
      );
    } catch (e) {
      setError(`Couldn't search for servers: ${errorText(e)}`);
    } finally {
      setFinding(false);
    }
  };

  const connect = async () => {
    const parsed = parseCvmServer(server());
    if (!parsed) {
      setError("Enter the server's hex pubkey, npub or nprofile");
      return;
    }
    const serverRelays = relaySet(usedRelays());
    setConnecting(true);
    setError(undefined);
    try {
      await remote()?.close();
      setRemote(undefined);
      setRemote(
        identity() === "app"
          ? await connectRemote(parsed.pubkey, serverRelays, "app")
          : await withSignerWidget(() =>
              connectRemote(parsed.pubkey, serverRelays, "signer"),
            ),
      );
    } catch (e) {
      setError(`Couldn't sign in: ${errorText(e)}`);
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = async () => {
    await remote()?.close();
    setRemote(undefined);
    setExisting(undefined);
  };

  // Show which chosen namespaces already hold data, once the names settle.
  // Each namespace is checked with a one-entry read, once per server.
  const checked = new Map<string, Promise<boolean>>();
  let checkedOn: CvmKvBackend | undefined;
  const hasData = (backend: CvmKvBackend, name: string) => {
    if (checkedOn !== backend) {
      checked.clear();
      checkedOn = backend;
    }
    let check = checked.get(name);
    if (!check) {
      check = namespaceHasData(backend, name);
      check.catch(() => checked.delete(name));
      checked.set(name, check);
    }
    return check;
  };
  let countTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on(
      () => [remote(), JSON.stringify(overrides)] as const,
      ([backend]) => {
        clearTimeout(countTimer);
        setExisting(undefined);
        let clean: NamespaceOverrides;
        try {
          clean = cleanOverrides(unwrap(overrides));
          setNamespaceError(undefined);
        } catch (e) {
          setNamespaceError(errorText(e));
          return;
        }
        if (!backend) return;
        countTimer = setTimeout(() => {
          Promise.all(
            STORAGE_GROUPS.map((group) =>
              hasData(backend, namespaceFor(group, clean)),
            ),
          )
            .then((held) => {
              if (remote() !== backend) return;
              setExisting(STORAGE_GROUPS.filter((_, i) => held[i]));
            })
            .catch(() => {});
        }, 500);
      },
    ),
  );
  onCleanup(() => clearTimeout(countTimer));

  const activate = async () => {
    const backend = remote();
    if (!backend) return;
    setBusy(true);
    setError(undefined);
    try {
      await activateRemote(
        backend,
        unwrap(overrides),
        copy() ? mode() : null,
        setProgress,
      );
    } catch (e) {
      setError(`Couldn't switch to the server: ${errorText(e)}`);
      setBusy(false);
      setProgress(undefined);
    }
  };

  return (
    <>
      <SettingsGroup
        title="Remote storage"
        description="Keep your settings, search history, sync sources, sync cursors and pinned media on a CVM KV server, a key-value store reached over Nostr. Every browser signed in with your key then shares them. Local relays and proxies always stay in this browser."
      >
        <p class="text-sm">
          This browser stores everything in IndexedDB right now.
        </p>
      </SettingsGroup>

      <SettingsGroup
        title="1. Choose a server"
        description="The relays the server listens on, and its public key."
      >
        <div class="space-y-2">
          <div class="font-semibold">Relays</div>
          <p class="text-sm text-base-content/70">
            Where the server is reached. The default is used while the list is
            empty.
          </p>
        </div>
        <ServerListInput
          kind="relay"
          values={relays()}
          onChange={setRelays}
          defaults={DEFAULT_RELAYS}
          placeholder="wss://relay.example.com"
          label="Add a server relay"
        />
        <Field
          label="Server"
          hint="The server's hex pubkey, npub or nprofile. An nprofile's relays replace the list above."
        >
          <input
            type="text"
            class="input input-bordered w-full font-mono"
            placeholder="npub1… or nprofile1…"
            value={server()}
            disabled={!!remote()}
            onInput={(e) => enterServer(e.currentTarget.value)}
          />
        </Field>
        <Show when={!remote()}>
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="btn"
              disabled={finding()}
              onClick={find}
            >
              <Show when={finding()}>
                <span class="loading loading-spinner" />
              </Show>
              Find servers on these relays
            </button>
          </div>
          <Show when={found()}>
            {(list) => (
              <Show
                when={list().length}
                fallback={
                  <p class="text-sm text-base-content/70">
                    No CVM KV servers announce themselves on these relays.
                  </p>
                }
              >
                <ul class="divide-y divide-base-300 rounded-box border border-base-300">
                  <For each={list()}>
                    {(pubkey) => (
                      <li class="flex items-center justify-between gap-2 p-3">
                        <span class="font-mono break-all">{pubkey}</span>
                        <button
                          type="button"
                          class="btn"
                          onClick={() => setServer(pubkey)}
                        >
                          Use
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            )}
          </Show>
        </Show>
      </SettingsGroup>

      <SettingsGroup
        title="2. Sign in"
        description="Namespaces on the server belong to the key that signs in, and no one else can read them."
      >
        <IdentityChoice
          identity={identity()}
          onChange={setIdentity}
          disabled={!!remote() || connecting()}
        />
        <Show when={identity() === "app"}>
          <AppKeyPanel locked={!!remote()} />
        </Show>
        <Show
          when={remote()}
          fallback={
            <button
              type="button"
              class="btn btn-primary"
              disabled={connecting() || !server().trim()}
              onClick={connect}
            >
              <Show when={connecting()}>
                <span class="loading loading-spinner" />
              </Show>
              Connect and sign in
            </button>
          }
        >
          {(backend) => (
            <div class="flex flex-wrap items-center justify-between gap-3">
              <p>
                Signed in as{" "}
                <span class="font-mono">
                  {short(npubEncode(backend().session.userPubkey))}
                </span>
              </p>
              <button
                type="button"
                class="btn"
                disabled={busy()}
                onClick={disconnect}
              >
                Use another server
              </button>
            </div>
          )}
        </Show>
        <Show when={error()}>{(text) => <ErrorText>{text()}</ErrorText>}</Show>
      </SettingsGroup>

      <Show when={remote()}>
        <NamespacesPanel
          error={namespaceError()}
          description="Each kind of data goes into its own namespace. The defaults suit most people; change them to keep separate sets of data, such as one per device or profile."
        >
          <NamespaceFields
            overrides={overrides}
            onChange={(group, value) => setOverrides(group, value)}
          />
          <button
            type="button"
            class="btn"
            onClick={() =>
              setOverrides(
                Object.fromEntries(STORAGE_GROUPS.map((g) => [g, undefined])),
              )
            }
          >
            Use the default namespaces
          </button>
        </NamespacesPanel>

        <SettingsGroup
          title="3. Move your data"
          description="Switching reloads the app with the server's data."
        >
          <Show
            when={existing()}
            fallback={
              <p class="text-sm text-base-content/70">
                Checking what the server holds…
              </p>
            }
          >
            <p class="text-sm">
              <Show
                when={existing()?.length}
                fallback="These namespaces are empty on the server."
              >
                These namespaces already hold data on the server:{" "}
                {existing()!.join(", ")}.
              </Show>
            </p>
          </Show>
          <ToggleField
            label="Copy this browser's data to the server"
            checked={copy()}
            onChange={setCopy}
          >
            Your data in this browser is kept either way, and used again if you
            stop using the server.
          </ToggleField>
          <Show when={copy()}>
            <CopyModeChoice
              mode={mode()}
              onChange={setMode}
              target="the server"
            />
          </Show>
          <button
            type="button"
            class="btn btn-primary"
            disabled={busy() || !!namespaceError()}
            onClick={activate}
          >
            <Show when={busy()}>
              <span class="loading loading-spinner" />
            </Show>
            Switch to remote storage
          </button>
          <Show when={busy() && progress()}>
            <p class="text-sm" role="status">
              {progressText(progress())}
            </p>
          </Show>
        </SettingsGroup>
      </Show>
    </>
  );
}

/** The server in use: its status, namespaces, and leaving it */
function RemoteStatus(props: {
  config: NonNullable<ReturnType<typeof remoteConfig>>;
}) {
  const skipped = isUsingLocalThisSession();
  const [overrides, setOverrides] = createStore<NamespaceOverrides>({
    ...props.config.namespaces,
  });
  const [namespaceError, setNamespaceError] = createSignal<string>();
  const [copy, setCopy] = createSignal(true);
  const [mode, setMode] = createSignal<CopyMode>("replace");
  const [logout, setLogout] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [progress, setProgress] = createSignal<CopyProgress>();
  const [error, setError] = createSignal<string>();

  const changedNamespaces = () => {
    try {
      const clean = cleanOverrides(unwrap(overrides));
      return JSON.stringify(clean) !== JSON.stringify(props.config.namespaces);
    } catch {
      return false;
    }
  };

  const saveNamespaces = async () => {
    try {
      const clean = cleanOverrides(unwrap(overrides));
      setNamespaceError(undefined);
      if (
        !confirm(
          "Reload using these namespaces? Data in the old namespaces stays on the server but isn't copied.",
        )
      )
        return;
      await updateNamespaces(clean);
    } catch (e) {
      setNamespaceError(errorText(e));
    }
  };

  const leave = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const run = () =>
        deactivateRemote({
          copy: copy() ? mode() : null,
          logout: logout(),
          onProgress: setProgress,
        });
      await (props.config.identity === "app" ? run() : withSignerWidget(run));
    } catch (e) {
      setError(`Couldn't stop using the server: ${errorText(e)}`);
      setBusy(false);
      setProgress(undefined);
    }
  };

  return (
    <>
      <SettingsGroup
        title="Remote storage"
        description="Your settings, search history, sync sources, sync cursors and pinned media are on a CVM KV server, with a copy in this browser. Local relays and proxies stay in this browser."
      >
        <Show when={skipped}>
          <div role="alert" class="alert alert-warning">
            <div class="space-y-2">
              <p>
                The server couldn't be reached when this tab loaded, so it is
                using this browser's data until it is closed. Changes made now
                stay in this browser.
              </p>
              <button type="button" class="btn" onClick={retryRemote}>
                Try the server again
              </button>
            </div>
          </div>
        </Show>
        <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
          <dt class="text-base-content/70">Server</dt>
          <dd class="font-mono break-all">{props.config.pubkey}</dd>
          <dt class="text-base-content/70">Relays</dt>
          <dd class="break-all">{props.config.relays.join(", ")}</dd>
          <dt class="text-base-content/70">Signed in as</dt>
          <dd class="break-all">
            <span class="font-mono">{npubEncode(props.config.userPubkey)}</span>
            <span class="block text-base-content/70">
              {props.config.identity === "app"
                ? "This app's own key"
                : "Your Nostr signer"}
            </span>
          </dd>
          <Show when={!skipped}>
            <dt class="text-base-content/70">Changes to send</dt>
            <dd>{pendingWrites() ? `${pendingWrites()} waiting` : "None"}</dd>
          </Show>
        </dl>
        <Show when={!skipped && storageWriteError()}>
          {(text) => (
            <ErrorText>Last write failed ({text()}); retrying.</ErrorText>
          )}
        </Show>
        <Show when={!skipped && storageSyncError()}>
          {(text) => (
            <ErrorText>
              Couldn't reach the server ({text()}); retrying. Changes are kept
              in this browser until it answers.
            </ErrorText>
          )}
        </Show>
      </SettingsGroup>

      <Show when={props.config.identity === "app"}>
        <SettingsGroup
          title="This app's key"
          description="The key this browser signs in to the server with. Without it the data on the server can't be reached, so keep a copy of the nsec."
        >
          <AppKeyPanel locked />
        </SettingsGroup>
      </Show>

      <NamespacesPanel
        open={Object.keys(props.config.namespaces).length > 0}
        error={namespaceError()}
        description="Changing a namespace reloads the app with whatever that namespace holds; nothing is copied."
      >
        <NamespaceFields
          overrides={overrides}
          onChange={(group, value) => setOverrides(group, value)}
        />
        <button
          type="button"
          class="btn"
          disabled={!changedNamespaces()}
          onClick={saveNamespaces}
        >
          Save namespaces and reload
        </button>
      </NamespacesPanel>

      <SettingsGroup
        title="Stop using remote storage"
        description="Go back to keeping everything in this browser. The server's data is left in place."
      >
        <ToggleField
          label="Copy the server's data to this browser"
          checked={copy()}
          onChange={setCopy}
        >
          Otherwise this browser goes back to the data it held before.
        </ToggleField>
        <Show when={copy()}>
          <CopyModeChoice
            mode={mode()}
            onChange={setMode}
            target="this browser"
          />
        </Show>
        <ToggleField
          label="Sign out of the server"
          checked={logout()}
          onChange={setLogout}
        >
          End this browser's login, so it needs a new signature to connect
          again.
        </ToggleField>
        <button
          type="button"
          class="btn btn-error btn-outline"
          disabled={busy()}
          onClick={leave}
        >
          <Show when={busy()}>
            <span class="loading loading-spinner" />
          </Show>
          Stop using remote storage
        </button>
        <Show when={busy() && progress()}>
          <p class="text-sm" role="status">
            {progressText(progress())}
          </p>
        </Show>
        <Show when={error()}>{(text) => <ErrorText>{text()}</ErrorText>}</Show>
      </SettingsGroup>
    </>
  );
}

export default function StorageSettings() {
  const config = remoteConfig();
  return (
    <Show when={config} fallback={<RemoteSetup />}>
      {(c) => <RemoteStatus config={c()} />}
    </Show>
  );
}
