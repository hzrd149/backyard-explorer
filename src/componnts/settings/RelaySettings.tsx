import type { SetStoreFunction } from "solid-js/store";
import { DEFAULT_LOCAL_RELAYS } from "../../services/ConfigService";
import type { SettingsDraft } from "./SettingsDraft";
import { SettingsGroup } from "./SettingsFields";
import { ServerListInput } from "./ServerInputs";

export default function RelaySettings(props: {
  draft: SettingsDraft;
  setDraft: SetStoreFunction<SettingsDraft>;
}) {
  return (
    <SettingsGroup
      title="Local relays"
      description="The relays window.nostrdb reads from and searches. Run a relay that supports NIP-50 search to search event content. The default is used while the list is empty."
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
  );
}
