import { createSignal, For, Show } from "solid-js";
import UserName from "../UserName";
import MonitorPickerDialog from "./MonitorPickerDialog";
import type { SetStoreFunction } from "solid-js/store";
import {
  DEFAULT_LOCAL_RELAYS,
  DEFAULT_LOOKUP_RELAYS,
} from "../../services/ConfigService";
import type { SettingsDraft } from "./SettingsDraft";
import { SettingsGroup } from "./SettingsFields";
import { ServerListInput } from "./ServerInputs";

export default function RelaySettings(props: {
  draft: SettingsDraft;
  setDraft: SetStoreFunction<SettingsDraft>;
}) {
  const [pickingMonitors, setPickingMonitors] = createSignal(false);
  return (
    <>
      <SettingsGroup
        title="Local relays"
        description="The relays window.nostrdb reads from and searches, and where sync copies events to. Run a relay that supports NIP-50 search to search event content. The default is used while the list is empty."
      >
        <ServerListInput
          kind="relay"
          values={props.draft.localRelays}
          onChange={(relays) => props.setDraft("localRelays", relays)}
          defaults={DEFAULT_LOCAL_RELAYS}
          placeholder="ws://localhost:4869"
          label="Add a local relay"
        />
      </SettingsGroup>

      <SettingsGroup
        title="Lookup relays"
        description="Asked for profiles, relay lists and events the local relays don't have. The defaults are used while the list is empty."
      >
        <ServerListInput
          kind="relay"
          values={props.draft.lookupRelays}
          onChange={(relays) => props.setDraft("lookupRelays", relays)}
          defaults={DEFAULT_LOOKUP_RELAYS}
          placeholder="wss://purplepag.es"
          label="Add a lookup relay"
        />
      </SettingsGroup>
      <SettingsGroup
        title="Trusted relay monitors"
        description="Choose up to two NIP-66 monitors. Sync skips relays when all selected monitors have stale reports for them. Recent connection failures also pause retries, even without monitors."
      >
        <div class="flex flex-wrap items-center gap-2">
          <For
            each={props.draft.sync.monitorPubkeys}
            fallback={
              <span class="text-sm opacity-70">No monitors selected</span>
            }
          >
            {(key) => (
              <span class="badge badge-outline" title={key}>
                <UserName pubkey={key} maxLength={24} clickable={false} />
              </span>
            )}
          </For>
          <button
            type="button"
            class="btn btn-sm"
            aria-haspopup="dialog"
            onClick={() => setPickingMonitors(true)}
          >
            Choose monitors
          </button>
        </div>
        <Show when={pickingMonitors()}>
          <MonitorPickerDialog
            selected={props.draft.sync.monitorPubkeys}
            apply={(keys) => props.setDraft("sync", "monitorPubkeys", keys)}
            close={() => setPickingMonitors(false)}
          />
        </Show>
      </SettingsGroup>
    </>
  );
}
