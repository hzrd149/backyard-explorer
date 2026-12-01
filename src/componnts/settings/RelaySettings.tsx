import type { SetStoreFunction } from "solid-js/store";
import { DEFAULT_LOCAL_RELAYS } from "../../services/ConfigService";
import type { SettingsDraft } from "./SettingsDraft";
import { Field, SettingsGroup } from "./SettingsFields";

export default function RelaySettings(props: {
  draft: SettingsDraft;
  setDraft: SetStoreFunction<SettingsDraft>;
}) {
  return (
    <SettingsGroup
      title="Local relays"
      description="The relays window.nostrdb reads from and searches. Run a relay that supports NIP-50 search to search event content."
    >
      <Field
        label="Relay URLs"
        optional
        hint={`One relay URL per line. Leave empty to use the default (${DEFAULT_LOCAL_RELAYS.join(", ")}).`}
      >
        <textarea
          placeholder={"ws://localhost:8080\nws://localhost:8081"}
          class="textarea textarea-bordered w-full font-mono"
          rows={4}
          value={props.draft.localRelays}
          onInput={(e) => props.setDraft("localRelays", e.currentTarget.value)}
        />
      </Field>
    </SettingsGroup>
  );
}
