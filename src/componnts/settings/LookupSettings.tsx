import { For, Show } from "solid-js";
import type { SetStoreFunction } from "solid-js/store";
import { DEFAULT_PRIMAL_RELAY } from "applesauce-extra/primal";
import {
  DEFAULT_NIP50_RELAY,
  DEFAULT_OPEN_RANKING_PROVIDER_URL,
  OPEN_RANKING_PROVIDER_URLS,
  RELATR_DEFAULT_RELAYS,
  RELATR_SERVER_PUBKEY,
} from "../../services/ConfigService";
import { parseCvmServer } from "../../services/CvmServer";
import { LOOKUP_PROVIDERS, type SettingsDraft } from "./SettingsDraft";
import { Field, SettingsGroup } from "./SettingsFields";
import { ServerInput, ServerListInput } from "./ServerInputs";

export default function LookupSettings(props: {
  draft: SettingsDraft;
  setDraft: SetStoreFunction<SettingsDraft>;
}) {
  const move = (index: number, offset: -1 | 1) => {
    const to = index + offset;
    if (to < 0 || to >= props.draft.providers.length) return;
    const providers = props.draft.providers.map((p) => ({ ...p }));
    [providers[index], providers[to]] = [providers[to], providers[index]];
    props.setDraft("providers", providers);
  };

  return (
    <SettingsGroup
      title="Lookup providers"
      description="Usernames in searches like by:alice and p:alice are resolved by trying each enabled provider from top to bottom."
    >
      <ol class="divide-y divide-base-300 rounded-box border border-base-300">
        <For each={props.draft.providers}>
          {(provider, index) => (
            <li>
              <div class="flex items-center gap-2 p-2 sm:gap-3 sm:p-3">
                <div class="flex shrink-0 flex-col">
                  <button
                    type="button"
                    class="btn btn-ghost btn-square"
                    disabled={index() === 0}
                    onClick={() => move(index(), -1)}
                    aria-label={`Move ${LOOKUP_PROVIDERS[provider.id].name} up`}
                    title="Move up"
                  >
                    <ChevronIcon class="rotate-180" />
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-square"
                    disabled={index() === props.draft.providers.length - 1}
                    onClick={() => move(index(), 1)}
                    aria-label={`Move ${LOOKUP_PROVIDERS[provider.id].name} down`}
                    title="Move down"
                  >
                    <ChevronIcon />
                  </button>
                </div>

                <label
                  class="flex min-w-0 flex-1 cursor-pointer items-center gap-3"
                  classList={{ "opacity-60": !provider.enabled }}
                >
                  <div class="min-w-0 flex-1">
                    <div class="font-semibold">
                      {LOOKUP_PROVIDERS[provider.id].name}
                    </div>
                    <div class="text-sm text-base-content/70">
                      {LOOKUP_PROVIDERS[provider.id].description}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    class="toggle shrink-0"
                    checked={provider.enabled}
                    onChange={(e) =>
                      props.setDraft(
                        "providers",
                        index(),
                        "enabled",
                        e.currentTarget.checked,
                      )
                    }
                  />
                </label>
              </div>

              <Show when={provider.enabled && provider.id !== "local"}>
                <div class="space-y-4 px-3 pb-4 sm:px-4 sm:pl-[4.25rem]">
                  <ProviderFields
                    id={provider.id}
                    draft={props.draft}
                    setDraft={props.setDraft}
                  />
                </div>
              </Show>
            </li>
          )}
        </For>
      </ol>
    </SettingsGroup>
  );
}

function ProviderFields(props: {
  id: SettingsDraft["providers"][number]["id"];
  draft: SettingsDraft;
  setDraft: SetStoreFunction<SettingsDraft>;
}) {
  return (
    <>
      <Show when={props.id === "primal"}>
        <ServerInput
          kind="relay"
          value={props.draft.primalCache}
          onChange={(url) => props.setDraft("primalCache", url)}
          defaultValue={DEFAULT_PRIMAL_RELAY}
          placeholder="wss://cache.example.com"
          label="Primal cache server URL"
        />
      </Show>

      <Show when={props.id === "nip50"}>
        <p class="text-sm text-base-content/70">
          A relay that supports NIP-50 search.
        </p>
        <ServerInput
          kind="relay"
          value={props.draft.nip50Relay}
          onChange={(url) => props.setDraft("nip50Relay", url)}
          defaultValue={DEFAULT_NIP50_RELAY}
          placeholder="wss://relay.example.com"
          label="NIP-50 search relay URL"
        />
      </Show>

      <Show when={props.id === "relatr"}>
        <Field
          label="Server"
          optional
          hint="The Relatr server's hex pubkey, npub or nprofile. An nprofile's relays replace the list below. Leave empty to use the default server, shown in the field."
        >
          <input
            type="text"
            placeholder={RELATR_SERVER_PUBKEY}
            class="input input-bordered w-full font-mono"
            value={props.draft.relatrPubkey}
            onInput={(e) => {
              // Stored as a hex pubkey and relays, however it was entered
              const value = e.currentTarget.value;
              const address = parseCvmServer(value);
              if (address?.relays.length)
                props.setDraft("relatrRelays", address.relays);
              props.setDraft("relatrPubkey", address?.pubkey ?? value);
            }}
          />
        </Field>
        <div class="space-y-2">
          <div class="font-semibold">Relays</div>
          <p class="text-sm text-base-content/70">
            Where the Relatr server is reached. The default is used while the
            list is empty.
          </p>
        </div>
        <ServerListInput
          kind="relay"
          values={props.draft.relatrRelays}
          onChange={(relays) => props.setDraft("relatrRelays", relays)}
          defaults={RELATR_DEFAULT_RELAYS}
          placeholder="wss://relay.example.com"
          label="Add a Relatr relay"
        />
      </Show>

      <Show when={props.id === "openranking"}>
        <p class="text-sm text-base-content/70">
          An Open Ranking (ORE) provider. Pick a known provider or enter another
          URL.
        </p>
        <ServerInput
          kind="http"
          value={props.draft.openRankingProvider}
          onChange={(url) => props.setDraft("openRankingProvider", url)}
          defaultValue={DEFAULT_OPEN_RANKING_PROVIDER_URL}
          placeholder="https://ranking.example.com"
          label="Open Ranking provider URL"
          suggestions={OPEN_RANKING_PROVIDER_URLS}
        />
      </Show>
    </>
  );
}

function ChevronIcon(props: { class?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      class={`h-5 w-5 ${props.class ?? ""}`}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      stroke-width="2"
      aria-hidden="true"
    >
      <path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" />
    </svg>
  );
}
