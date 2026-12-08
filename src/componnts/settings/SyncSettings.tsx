import { createMemo, createSignal, For, Show } from "solid-js";
import { MAX_SYNC_MONITORS } from "../../services/SyncConfig";
import {
  discoverSyncMonitors,
  syncMonitors$,
} from "../../services/SyncMonitors";
import { use$ } from "../../services/Reactive";
import UserName from "../UserName";
import type { SetStoreFunction } from "solid-js/store";
import type { SettingsDraft } from "./SettingsDraft";
import { Field, SettingsGroup, ToggleField } from "./SettingsFields";
import { ServerListInput } from "./ServerInputs";
import type { SyncSettingsDraft } from "./SyncSettingsDraft";

const AUTO_SYNC_CHOICES: [string, string][] = [
  ["", "Off"],
  ["5", "Every 5 minutes"],
  ["15", "Every 15 minutes"],
  ["30", "Every 30 minutes"],
  ["60", "Every hour"],
  ["360", "Every 6 hours"],
];

const PERFORMANCE: [keyof SyncSettingsDraft, string, string?][] = [
  ["relayConcurrency", "Relays at once"],
  ["publishConcurrency", "Publishes at once"],
  ["timeoutSeconds", "Timeout (seconds)"],
  ["pageSize", "Page size"],
  ["maxRelaysPerUser", "Most relays per author", "No limit"],
];

/** The sync controller, loaded on demand since it brings its own relay pool */
const controller = () => import("../../services/SyncController");

function MonitorPicker(props: {
  selected: string[];
  change: (keys: string[]) => void;
}) {
  const status = use$(discoverSyncMonitors);
  const monitors = use$(() => syncMonitors$);
  const keys = createMemo(() => [
    ...new Set([
      ...props.selected,
      ...(monitors() ?? []).map((m) => m.event.pubkey),
    ]),
  ]);
  return (
    <SettingsGroup
      title="Trusted relay monitors"
      description="Select up to two NIP-66 monitors. Sync skips a source when all selected monitors report it offline. Unknown relays are still tried. Leave empty to disable."
    >
      <For each={keys()}>
        {(key) => {
          const checked = () => props.selected.includes(key);
          const frequency = () =>
            monitors()?.find((m) => m.event.pubkey === key)?.frequency;
          return (
            <label class="flex items-center gap-3">
              <input
                type="checkbox"
                class="checkbox"
                checked={checked()}
                disabled={
                  !checked() && props.selected.length >= MAX_SYNC_MONITORS
                }
                onChange={(e) =>
                  props.change(
                    e.currentTarget.checked
                      ? [...props.selected, key]
                      : props.selected.filter((k) => k !== key),
                  )
                }
              />
              <span class="min-w-0">
                <UserName pubkey={key} clickable={false} />
                <Show when={frequency()}>
                  {(seconds) => (
                    <span class="ml-2 text-xs">Every {seconds()}s</span>
                  )}
                </Show>
                <code class="block break-all text-xs opacity-60">{key}</code>
              </span>
            </label>
          );
        }}
      </For>
      <span role="status" class="text-sm opacity-70">
        {status() === "loading"
          ? "Looking for monitors…"
          : status() === "unavailable"
            ? "Monitor directory unavailable."
            : !keys().length
              ? "No monitors found."
              : ""}
      </span>
    </SettingsGroup>
  );
}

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
        title="Extra relays"
        description="Searched for every author alongside their outboxes, unless skipped by your relay monitors."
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

      <MonitorPicker
        selected={sync().monitorPubkeys}
        change={(keys) => set("monitorPubkeys", keys)}
      />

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
          hint="Fetched but never copied to your local relays."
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
        title="Sync progress"
        description="Each person syncs from where their last sync left off. Forgetting this takes effect immediately."
      >
        <div class="flex flex-wrap gap-3">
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
                return "Sync progress forgotten. The next sync loads full histories.";
              });
            }}
          >
            Forget sync progress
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
