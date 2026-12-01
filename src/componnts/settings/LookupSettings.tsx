import { For, Show } from "solid-js";
import type { SetStoreFunction } from "solid-js/store";
import {
  DEFAULT_NIP50_RELAY,
  DEFAULT_OPEN_RANKING_PROVIDER_URL,
  OPEN_RANKING_PROVIDER_URLS,
} from "../../services/ConfigService";
import { LOOKUP_PROVIDERS, type SettingsDraft } from "./SettingsDraft";
import { Field, SettingsGroup } from "./SettingsFields";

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
      <ol class="space-y-3">
        <For each={props.draft.providers}>
          {(provider, index) => (
            <li class="rounded-box border border-base-300">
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
                <div class="space-y-4 border-t border-base-300 p-3 sm:p-4">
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
        <Field
          label="Primal cache server URL"
          optional
          hint="Override the default Primal cache server."
        >
          <input
            type="text"
            placeholder="wss://cache2.primal.net/v1"
            class="input input-bordered w-full"
            value={props.draft.primalCache}
            onInput={(e) =>
              props.setDraft("primalCache", e.currentTarget.value)
            }
          />
        </Field>
      </Show>

      <Show when={props.id === "nip50"}>
        <Field
          label="Relay URL"
          optional
          hint={`A relay that supports NIP-50 search. Leave empty to use ${DEFAULT_NIP50_RELAY}.`}
        >
          <input
            type="text"
            placeholder={DEFAULT_NIP50_RELAY}
            class="input input-bordered w-full"
            value={props.draft.nip50Relay}
            onInput={(e) => props.setDraft("nip50Relay", e.currentTarget.value)}
          />
        </Field>
      </Show>

      <Show when={props.id === "relatr"}>
        <Field
          label="Relatr server pubkey"
          optional
          hint="Public key of the Relatr server. Leave empty to use the default server."
        >
          <input
            type="text"
            placeholder="npub1... or hex pubkey"
            class="input input-bordered w-full font-mono"
            value={props.draft.relatrPubkey}
            onInput={(e) =>
              props.setDraft("relatrPubkey", e.currentTarget.value)
            }
          />
        </Field>
        <Field
          label="Relatr relay URLs"
          optional
          hint="One relay URL per line to reach the Relatr server. Leave empty to use the default."
        >
          <textarea
            placeholder={"wss://relay1.example.com\nwss://relay2.example.com"}
            class="textarea textarea-bordered w-full font-mono"
            rows={3}
            value={props.draft.relatrRelays}
            onInput={(e) =>
              props.setDraft("relatrRelays", e.currentTarget.value)
            }
          />
        </Field>
      </Show>

      <Show when={props.id === "openranking"}>
        <Field
          label="Provider URL"
          optional
          hint="Base URL of an Open Ranking (ORE) provider. Choose a known provider or enter a custom URL."
        >
          <input
            type="text"
            list="open-ranking-providers"
            placeholder={DEFAULT_OPEN_RANKING_PROVIDER_URL}
            class="input input-bordered w-full"
            value={props.draft.openRankingProvider}
            onInput={(e) =>
              props.setDraft("openRankingProvider", e.currentTarget.value)
            }
          />
          <datalist id="open-ranking-providers">
            <For each={OPEN_RANKING_PROVIDER_URLS}>
              {(url) => <option value={url} />}
            </For>
          </datalist>
        </Field>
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
