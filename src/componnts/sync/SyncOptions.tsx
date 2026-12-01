import { createMemo, createSignal, For, Show } from "solid-js";
import { createStore, unwrap } from "solid-js/store";
import {
  clearSyncCursors,
  exportSyncConfig,
  exportSyncState,
  importSyncConfig,
  importSyncState,
  resetSyncSettings,
  syncStore,
  updateSyncConfig,
} from "../../services/SyncController";
import type { SyncAppConfig } from "../../services/SyncTypes";
import { Field, SettingsGroup, ToggleField } from "../settings/SettingsFields";

/** The options form, with numbers and lists as the text being edited */
interface Draft {
  destination: string;
  lookupRelays: string;
  extraRelays: string;
  includeKinds: string;
  excludeKinds: string;
  autoSyncMinutes: string;
  relayAuth: boolean;
  batchSize: string;
  authorConcurrency: string;
  relayConcurrency: string;
  publishConcurrency: string;
  timeoutSeconds: string;
  pageSize: string;
  maxConnections: string;
  maxRelaysPerUser: string;
}

function draftFrom(config: SyncAppConfig): Draft {
  return {
    destination: config.destination,
    lookupRelays: config.lookupRelays.join("\n"),
    extraRelays: config.extraRelays.join("\n"),
    includeKinds: config.kinds.include?.join(", ") ?? "",
    excludeKinds: config.kinds.exclude.join(", "),
    autoSyncMinutes: String(config.autoSyncMinutes ?? ""),
    relayAuth: config.relayAuth,
    batchSize: String(config.sync.batchSize),
    authorConcurrency: String(config.sync.authorConcurrency),
    relayConcurrency: String(config.sync.relayConcurrency),
    publishConcurrency: String(config.sync.publishConcurrency),
    timeoutSeconds: String(config.sync.timeoutMs / 1000),
    pageSize: String(config.sync.pageSize),
    maxConnections: String(config.sync.maxConnections ?? ""),
    maxRelaysPerUser: String(config.sync.maxRelaysPerUser ?? ""),
  };
}

const lines = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((line) => line.trim())
    .filter(Boolean);

function kinds(text: string, name: string): number[] {
  return lines(text).map((value) => {
    if (!/^\d+$/.test(value)) throw new Error(`${name}: ${value} isn't a kind`);
    return Number(value);
  });
}

function number(text: string, name: string): number {
  const value = Number(text.trim());
  if (!text.trim() || !Number.isFinite(value))
    throw new Error(`${name} must be a number`);
  return value;
}

const optional = (text: string, name: string) =>
  text.trim() ? number(text, name) : null;

/** Builds a config from the form; parseSyncConfig then validates it */
function configFrom(draft: Draft, current: SyncAppConfig): SyncAppConfig {
  const include = kinds(draft.includeKinds, "Kinds to sync");
  return {
    ...current,
    destination: draft.destination,
    lookupRelays: lines(draft.lookupRelays),
    extraRelays: lines(draft.extraRelays),
    kinds: {
      include: include.length ? include : null,
      exclude: kinds(draft.excludeKinds, "Kinds to skip"),
    },
    autoSyncMinutes: optional(draft.autoSyncMinutes, "Automatic sync"),
    relayAuth: draft.relayAuth,
    sync: {
      batchSize: number(draft.batchSize, "Authors per batch"),
      authorConcurrency: number(draft.authorConcurrency, "Batches at once"),
      relayConcurrency: number(draft.relayConcurrency, "Relays at once"),
      publishConcurrency: number(draft.publishConcurrency, "Publishes at once"),
      timeoutMs: Math.round(number(draft.timeoutSeconds, "Timeout") * 1000),
      pageSize: number(draft.pageSize, "Page size"),
      maxConnections: optional(draft.maxConnections, "Most relays per batch"),
      maxRelaysPerUser: optional(
        draft.maxRelaysPerUser,
        "Most relays per author",
      ),
    },
  };
}

const AUTO_SYNC_CHOICES: [string, string][] = [
  ["", "Off"],
  ["5", "Every 5 minutes"],
  ["15", "Every 15 minutes"],
  ["30", "Every 30 minutes"],
  ["60", "Every hour"],
  ["360", "Every 6 hours"],
];

export default function SyncOptions() {
  const initial = () => draftFrom(unwrap(syncStore.config));
  const [draft, setDraft] = createStore<Draft>(initial());
  const [saved, setSaved] = createSignal(JSON.stringify(initial()));
  const [error, setError] = createSignal<string>();
  const [notice, setNotice] = createSignal<string>();
  const dirty = createMemo(() => JSON.stringify(draft) !== saved());

  const save = () => {
    setError(undefined);
    setNotice(undefined);
    try {
      updateSyncConfig(configFrom({ ...draft }, unwrap(syncStore.config)));
      const fresh = initial();
      setDraft(fresh);
      setSaved(JSON.stringify(fresh));
      setNotice("Options saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const discard = () => {
    setDraft(initial());
    setError(undefined);
  };

  /** Re-reads the form after the config changed elsewhere */
  const reload = () => {
    const fresh = initial();
    setDraft(fresh);
    setSaved(JSON.stringify(fresh));
  };

  const importFile = async (
    file: File | undefined,
    apply: (text: string) => string,
  ) => {
    if (!file) return;
    setError(undefined);
    setNotice(undefined);
    try {
      setNotice(apply(await file.text()));
      reload();
    } catch (cause) {
      setError(
        `Couldn't import ${file.name}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  };

  const text = (key: keyof Draft) => ({
    value: draft[key] as string,
    onInput: (e: InputEvent & { currentTarget: { value: string } }) =>
      setDraft(key, e.currentTarget.value),
  });

  return (
    <div class="space-y-6">
      <Show when={dirty() || error() || notice()}>
        <div class="sticky top-0 z-10 flex flex-wrap items-center justify-end gap-2 rounded-box border border-base-300 bg-base-100 p-3 shadow-sm">
          <span
            class="mr-auto text-sm"
            role="status"
            classList={{
              "text-error": !!error(),
              "text-success": !error() && !dirty(),
            }}
          >
            {error() ?? (dirty() ? "Unsaved changes" : notice())}
          </span>
          <Show when={dirty()}>
            <button type="button" class="btn btn-ghost" onClick={discard}>
              Discard
            </button>
            <button type="button" class="btn btn-primary" onClick={save}>
              Save
            </button>
          </Show>
        </div>
      </Show>

      <SettingsGroup
        title="Schedule"
        description="Syncs only run while this app is open in a browser tab. Only one tab syncs at a time."
      >
        <Field label="Automatic sync">
          <select
            class="select w-full"
            value={draft.autoSyncMinutes}
            onChange={(e) => setDraft("autoSyncMinutes", e.currentTarget.value)}
          >
            <For each={AUTO_SYNC_CHOICES}>
              {([value, label]) => <option value={value}>{label}</option>}
            </For>
            <Show
              when={
                draft.autoSyncMinutes &&
                !AUTO_SYNC_CHOICES.some(([v]) => v === draft.autoSyncMinutes)
              }
            >
              <option value={draft.autoSyncMinutes}>
                Every {draft.autoSyncMinutes} minutes
              </option>
            </Show>
          </select>
        </Field>
      </SettingsGroup>

      <SettingsGroup
        title="Relays"
        description="Where events are copied to, and where to find out which relays people publish to."
      >
        <Field
          label="Destination relay"
          hint="Synced events are published here, normally your local relay."
        >
          <input
            class="input w-full font-mono"
            {...text("destination")}
            spellcheck={false}
          />
        </Field>
        <Field
          label="Lookup relays"
          hint="Used to find relay lists (NIP-65), profiles and lists. One per line."
        >
          <textarea
            class="textarea w-full font-mono"
            rows={3}
            {...text("lookupRelays")}
            spellcheck={false}
          />
        </Field>
        <Field
          label="Extra relays"
          optional
          hint="Always searched for every author, on top of the relays they list."
        >
          <textarea
            class="textarea w-full font-mono"
            rows={2}
            {...text("extraRelays")}
            spellcheck={false}
          />
        </Field>
        <ToggleField
          label="Sign in to relays that ask"
          checked={draft.relayAuth}
          onChange={(checked) => setDraft("relayAuth", checked)}
        >
          Answer NIP-42 AUTH challenges with your signer. Off, relays that
          require sign-in are skipped.
        </ToggleField>
      </SettingsGroup>

      <SettingsGroup title="Event kinds">
        <Field
          label="Kinds to sync"
          optional
          hint="Comma-separated, e.g. 0, 1, 3, 6, 7. Empty syncs every kind."
        >
          <input
            class="input w-full"
            {...text("includeKinds")}
            placeholder="All kinds"
          />
        </Field>
        <Field
          label="Kinds to skip"
          optional
          hint="Fetched but never copied to the destination."
        >
          <input class="input w-full" {...text("excludeKinds")} />
        </Field>
      </SettingsGroup>

      <SettingsGroup
        title="Performance"
        description="Defaults suit most setups. Raise the page size if relays without NIP-77 drop events."
      >
        <div class="grid gap-5 sm:grid-cols-2">
          <Field label="Authors per batch">
            <input
              type="number"
              min="1"
              class="input w-full"
              {...text("batchSize")}
            />
          </Field>
          <Field label="Batches at once">
            <input
              type="number"
              min="1"
              class="input w-full"
              {...text("authorConcurrency")}
            />
          </Field>
          <Field label="Relays at once">
            <input
              type="number"
              min="1"
              class="input w-full"
              {...text("relayConcurrency")}
            />
          </Field>
          <Field label="Publishes at once">
            <input
              type="number"
              min="1"
              class="input w-full"
              {...text("publishConcurrency")}
            />
          </Field>
          <Field label="Timeout (seconds)">
            <input
              type="number"
              min="1"
              class="input w-full"
              {...text("timeoutSeconds")}
            />
          </Field>
          <Field label="Page size">
            <input
              type="number"
              min="1"
              class="input w-full"
              {...text("pageSize")}
            />
          </Field>
          <Field label="Most relays per batch" optional>
            <input
              type="number"
              min="1"
              class="input w-full"
              placeholder="No limit"
              {...text("maxConnections")}
            />
          </Field>
          <Field label="Most relays per author" optional>
            <input
              type="number"
              min="1"
              class="input w-full"
              placeholder="No limit"
              {...text("maxRelaysPerUser")}
            />
          </Field>
        </div>
      </SettingsGroup>

      <SettingsGroup
        title="Move from the nostr-sync CLI"
        description={
          <>
            Import <code>nostr-sync.json</code> to bring over sources and
            settings, and <code>nostr-sync.state.json</code> to continue from
            its cursors. Exports work with the CLI too.
          </>
        }
      >
        <div class="flex flex-wrap gap-2">
          <label class="btn">
            Import config
            <input
              type="file"
              accept=".json,application/json"
              class="hidden"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (
                  file &&
                  !confirm(
                    "Replace your sync sources and options with this file?",
                  )
                )
                  return;
                void importFile(file, (text) => {
                  const count = importSyncConfig(text);
                  return `Imported options and ${count} sources.`;
                });
              }}
            />
          </label>
          <label class="btn">
            Import cursors
            <input
              type="file"
              accept=".json,application/json"
              class="hidden"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                void importFile(file, (text) => {
                  const count = importSyncState(text);
                  return `Imported cursors: ${count} moved forward.`;
                });
              }}
            />
          </label>
          <button type="button" class="btn" onClick={exportSyncConfig}>
            Export config
          </button>
          <button type="button" class="btn" onClick={exportSyncState}>
            Export cursors
          </button>
        </div>
      </SettingsGroup>

      <SettingsGroup title="Reset">
        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            class="btn btn-ghost text-error"
            disabled={!!syncStore.run?.running}
            onClick={() => {
              if (
                !confirm(
                  "Forget where every author was synced up to? The next sync loads full histories again.",
                )
              )
                return;
              clearSyncCursors();
              setNotice("Cursors cleared.");
            }}
          >
            Clear cursors
          </button>
          <button
            type="button"
            class="btn btn-ghost text-error"
            onClick={() => {
              if (
                !confirm(
                  "Reset sync options to their defaults? Sources are kept.",
                )
              )
                return;
              resetSyncSettings();
              reload();
              setNotice("Options reset.");
            }}
          >
            Reset options
          </button>
        </div>
      </SettingsGroup>
    </div>
  );
}
