import { createSignal, For, Show } from "solid-js";
import type { SetStoreFunction } from "solid-js/store";
import type { SettingsDraft } from "./SettingsDraft";
import { Field, SettingsGroup, ToggleField } from "./SettingsFields";
import { ServerInput, ServerListInput } from "./ServerInputs";
import {
  defaultSyncDestination,
  type SyncSettingsDraft,
} from "./SyncSettingsDraft";

const AUTO_SYNC_CHOICES: [string, string][] = [
  ["", "Off"],
  ["5", "Every 5 minutes"],
  ["15", "Every 15 minutes"],
  ["30", "Every 30 minutes"],
  ["60", "Every hour"],
  ["360", "Every 6 hours"],
];

const PERFORMANCE: [keyof SyncSettingsDraft, string, string?][] = [
  ["batchSize", "Authors per batch"],
  ["authorConcurrency", "Batches at once"],
  ["relayConcurrency", "Relays at once"],
  ["publishConcurrency", "Publishes at once"],
  ["timeoutSeconds", "Timeout (seconds)"],
  ["pageSize", "Page size"],
  ["maxConnections", "Most relays per batch", "No limit"],
  ["maxRelaysPerUser", "Most relays per author", "No limit"],
];

/** The sync controller, loaded on demand since it brings its own relay pool */
const controller = () => import("../../services/SyncController");

export default function SyncSettings(props: {
  draft: SettingsDraft;
  setDraft: SetStoreFunction<SettingsDraft>;
}) {
  const sync = () => props.draft.sync;
  const set = <K extends keyof SyncSettingsDraft>(
    key: K,
    value: SyncSettingsDraft[K],
  ) => props.setDraft("sync", key, value);

  const [message, setMessage] = createSignal<{ ok: boolean; text: string }>();
  const act = async (run: () => Promise<string>) => {
    setMessage(undefined);
    try {
      setMessage({ ok: true, text: await run() });
    } catch (error) {
      setMessage({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const importConfig = (file: File) =>
    act(async () => {
      const { importSyncConfig } = await controller();
      importSyncConfig(await file.text());
      // The form shows the options it was opened with, so reload them
      sessionStorage.setItem("backyard-settings-saved", "1");
      window.location.reload();
      return "Imported";
    });

  const importCursors = (file: File) =>
    act(async () => {
      const { importSyncState } = await controller();
      const advanced = importSyncState(await file.text());
      return `Imported cursors: ${advanced} moved forward.`;
    });

  return (
    <>
      <SettingsGroup
        title="Schedule"
        description="Syncs only run while this app is open in a browser tab, and only one tab syncs at a time. Choose who to sync on the sync page."
      >
        <Field label="Automatic sync">
          <select
            class="select w-full"
            value={sync().autoSyncMinutes}
            onChange={(e) => set("autoSyncMinutes", e.currentTarget.value)}
          >
            <For each={AUTO_SYNC_CHOICES}>
              {([value, label]) => <option value={value}>{label}</option>}
            </For>
            <Show
              when={
                sync().autoSyncMinutes &&
                !AUTO_SYNC_CHOICES.some(([v]) => v === sync().autoSyncMinutes)
              }
            >
              <option value={sync().autoSyncMinutes}>
                Every {sync().autoSyncMinutes} minutes
              </option>
            </Show>
          </select>
        </Field>
      </SettingsGroup>

      <SettingsGroup
        title="Destination relay"
        description="Synced events are published here. The first local relay is used unless you choose another."
      >
        <ServerInput
          kind="relay"
          value={sync().destination}
          onChange={(url) => set("destination", url)}
          defaultValue={defaultSyncDestination(props.draft.localRelays)}
          placeholder="ws://localhost:4869"
          label="Destination relay URL"
        />
      </SettingsGroup>

      <SettingsGroup
        title="Lookup relays"
        description="Used to find which relays people publish to (NIP-65), and to load profiles and lists."
      >
        <ServerListInput
          kind="relay"
          values={sync().lookupRelays}
          onChange={(relays) => set("lookupRelays", relays)}
          emptyText="No lookup relays. Only extra relays are searched."
          placeholder="wss://purplepag.es"
          label="Add a lookup relay"
        />
      </SettingsGroup>

      <SettingsGroup
        title="Extra relays"
        description="Always searched for every author, on top of the relays they publish to."
      >
        <ServerListInput
          kind="relay"
          values={sync().extraRelays}
          onChange={(relays) => set("extraRelays", relays)}
          emptyText="No extra relays"
          placeholder="wss://relay.example.com"
          label="Add an extra relay"
        />
        <ToggleField
          label="Sign in to relays that ask"
          checked={sync().relayAuth}
          onChange={(checked) => set("relayAuth", checked)}
        >
          Answer NIP-42 AUTH challenges with your signer. When off, relays that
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
            value={sync().includeKinds}
            onInput={(e) => set("includeKinds", e.currentTarget.value)}
            placeholder="All kinds"
          />
        </Field>
        <Field
          label="Kinds to skip"
          optional
          hint="Fetched but never copied to the destination."
        >
          <input
            class="input w-full"
            value={sync().excludeKinds}
            onInput={(e) => set("excludeKinds", e.currentTarget.value)}
          />
        </Field>
      </SettingsGroup>

      <SettingsGroup
        title="Performance"
        description="The defaults suit most setups. Raise the page size if relays without NIP-77 report events they couldn't page through."
      >
        <div class="grid gap-5 sm:grid-cols-2">
          <For each={PERFORMANCE}>
            {([key, label, placeholder]) => (
              <Field label={label} optional={!!placeholder}>
                <input
                  type="number"
                  min="1"
                  class="input w-full"
                  placeholder={placeholder}
                  value={sync()[key] as string}
                  onInput={(e) => set(key, e.currentTarget.value)}
                />
              </Field>
            )}
          </For>
        </div>
      </SettingsGroup>

      <SettingsGroup
        title="nostr-sync CLI"
        description={
          <>
            Import <code>nostr-sync.json</code> to bring over its sources and
            options, and <code>nostr-sync.state.json</code> to continue from its
            cursors. Exports work with the CLI too. These actions take effect
            immediately.
          </>
        }
      >
        <div class="flex flex-wrap gap-3">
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
                  confirm(
                    "Replace your sync sources and options with this file? Unsaved settings are discarded and the app reloads.",
                  )
                )
                  void importConfig(file);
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
                if (file) void importCursors(file);
              }}
            />
          </label>
          <button
            type="button"
            class="btn"
            onClick={() =>
              void act(async () => {
                (await controller()).exportSyncConfig();
                return "Exported nostr-sync.json";
              })
            }
          >
            Export config
          </button>
          <button
            type="button"
            class="btn"
            onClick={() =>
              void act(async () => {
                (await controller()).exportSyncState();
                return "Exported nostr-sync.state.json";
              })
            }
          >
            Export cursors
          </button>
          <button
            type="button"
            class="btn btn-error btn-outline"
            onClick={() => {
              if (
                !confirm(
                  "Forget where every author was synced up to? The next sync loads full histories again.",
                )
              )
                return;
              void act(async () => {
                const { clearSyncCursors, isSyncing } = await controller();
                if (isSyncing()) throw new Error("Stop the running sync first");
                clearSyncCursors();
                return "Cursors cleared.";
              });
            }}
          >
            Clear cursors
          </button>
        </div>
        <Show when={message()}>
          {(m) => (
            <div
              class="text-sm"
              classList={{
                "text-base-content/70": m().ok,
                "text-error": !m().ok,
              }}
              role="status"
            >
              {m().text}
            </div>
          )}
        </Show>
      </SettingsGroup>
    </>
  );
}
