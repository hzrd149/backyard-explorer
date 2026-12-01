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
    </>
  );
}
