import { createSignal, Show, For } from "solid-js";
import {
  DEFAULT_LOOKUP_PROVIDERS,
  DEFAULT_NIP50_RELAY,
  DEFAULT_OPEN_RANKING_PROVIDER_URL,
  OPEN_RANKING_PROVIDER_URLS,
  getConfig,
  updateConfig,
  resetConfig,
  type Config,
  type LookupProviderId,
} from "../services/ConfigService";
import {
  blobPinsToCsv,
  clearBlobPins,
  listBlobPins,
  parseBlobPinsCsv,
  saveBlobPins,
} from "../services/BlobPins";

interface ConfigModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface Provider {
  id: LookupProviderId;
  enabled: boolean;
  name: string;
  description: string;
}

export default function ConfigModal(props: ConfigModalProps) {
  // Load current config
  const currentConfig = getConfig();

  // Initialize providers array from config, preserving order
  const initProviders = (): Provider[] => {
    const configProviders =
      currentConfig.lookupProviders || DEFAULT_LOOKUP_PROVIDERS;
    const allProviders: Record<
      LookupProviderId,
      Omit<Provider, "id" | "enabled">
    > = {
      primal: {
        name: "Primal",
        description: "Uses Primal cache server for user search",
      },
      local: {
        name: "Local",
        description: "Uses NIP-50 search on local relays for user search",
      },
      nip50: {
        name: "Remote Relay",
        description: "Uses NIP-50 search on a remote relay for user search",
      },
      relatr: {
        name: "Relatr",
        description:
          "Uses the Relatr trust-scored search server (ContextVM over Nostr)",
      },
      openranking: {
        name: "Open Ranking",
        description:
          "Uses an Open Ranking (ORE) web-of-trust provider for user search",
      },
    };

    // Create ordered list from config
    const orderedProviders: Provider[] = configProviders.map((id) => ({
      id,
      enabled: true,
      ...allProviders[id],
    }));

    // Add any missing providers at the end (disabled)
    const existingIds = new Set(configProviders);
    (Object.keys(allProviders) as LookupProviderId[]).forEach((id) => {
      if (!existingIds.has(id)) {
        orderedProviders.push({
          id,
          enabled: false,
          ...allProviders[id],
        });
      }
    });

    return orderedProviders;
  };

  // Form state
  const [providers, setProviders] = createSignal<Provider[]>(initProviders());
  const [expandedProvider, setExpandedProvider] =
    createSignal<LookupProviderId | null>(null);

  const [localRelays, setLocalRelays] = createSignal(
    currentConfig.localRelays?.join("\n") || "",
  );
  const [primalCache, setPrimalCache] = createSignal(
    currentConfig.primal?.cache || "",
  );
  const [nip50Relay, setNip50Relay] = createSignal(
    currentConfig.nip50?.relay || DEFAULT_NIP50_RELAY,
  );
  const [relatrPubkey, setRelatrPubkey] = createSignal(
    currentConfig.relatr?.pubkey || "",
  );
  const [relatrRelays, setRelatrRelays] = createSignal(
    currentConfig.relatr?.relays?.join("\n") || "",
  );
  const [openRankingProvider, setOpenRankingProvider] = createSignal(
    currentConfig.openRanking?.provider || DEFAULT_OPEN_RANKING_PROVIDER_URL,
  );
  const [blossomProxy, setBlossomProxy] = createSignal(
    currentConfig.blossomProxy || "",
  );
  const [autoPinMedia, setAutoPinMedia] = createSignal(
    currentConfig.autoPinMedia !== false,
  );
  const [autoTrustMedia, setAutoTrustMedia] = createSignal(
    currentConfig.autoTrustMedia !== false,
  );
  const [pinCount, setPinCount] = createSignal(listBlobPins().length);
  const [pinMessage, setPinMessage] = createSignal<string>();

  const exportPins = () => {
    const blob = new Blob([blobPinsToCsv(listBlobPins())], {
      type: "text/csv",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `media-pins-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const importPins = async (file: File) => {
    try {
      const { pins, skipped } = parseBlobPinsCsv(await file.text());
      await saveBlobPins(pins);
      setPinCount(listBlobPins().length);
      const lines =
        skipped.length > 5
          ? `${skipped.slice(0, 5).join(", ")}, …`
          : skipped.join(", ");
      setPinMessage(
        `Imported ${pins.length} ${pins.length === 1 ? "pin" : "pins"}` +
          (skipped.length
            ? `, skipped ${skipped.length} invalid ${skipped.length === 1 ? "row" : "rows"} (line ${lines})`
            : ""),
      );
    } catch (error) {
      setPinMessage(
        `Couldn't import ${file.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const [saveSuccess, setSaveSuccess] = createSignal(false);

  // Helper functions for reordering providers
  const moveProviderUp = (index: number) => {
    if (index === 0) return;
    setProviders((prev) => {
      const newProviders = [...prev];
      [newProviders[index - 1], newProviders[index]] = [
        newProviders[index],
        newProviders[index - 1],
      ];
      return newProviders;
    });
  };

  const moveProviderDown = (index: number) => {
    const currentProviders = providers();
    if (index === currentProviders.length - 1) return;
    setProviders((prev) => {
      const newProviders = [...prev];
      [newProviders[index], newProviders[index + 1]] = [
        newProviders[index + 1],
        newProviders[index],
      ];
      return newProviders;
    });
  };

  const toggleProvider = (id: LookupProviderId, enabled: boolean) => {
    setProviders((prev) =>
      prev.map((p) => (p.id === id ? { ...p, enabled } : p)),
    );
  };

  const toggleExpanded = (id: LookupProviderId) => {
    setExpandedProvider((prev) => (prev === id ? null : id));
  };

  const handleSave = () => {
    // Build lookup provider order from providers signal
    const enabledProviders = providers()
      .filter((p) => p.enabled)
      .map((p) => p.id);

    // Parse local relays
    const parsedLocalRelays = localRelays()
      .split("\n")
      .map((r) => r.trim())
      .filter((r) => r.length > 0);

    // Parse relatr relays
    const parsedRelatrRelays = relatrRelays()
      .split("\n")
      .map((r) => r.trim())
      .filter((r) => r.length > 0);

    // Check if each provider is enabled
    const primalEnabled =
      providers().find((p) => p.id === "primal")?.enabled ?? false;
    const nip50Enabled =
      providers().find((p) => p.id === "nip50")?.enabled ?? false;
    const relatrEnabled =
      providers().find((p) => p.id === "relatr")?.enabled ?? false;
    const openRankingEnabled =
      providers().find((p) => p.id === "openranking")?.enabled ?? false;

    const updates: Config = {
      // Only set localRelays if not empty, otherwise use the app default
      ...(parsedLocalRelays.length > 0
        ? { localRelays: parsedLocalRelays }
        : {}),
      primal: primalEnabled
        ? { cache: primalCache().trim() || undefined }
        : undefined,
      nip50: nip50Enabled
        ? { relay: nip50Relay().trim() || undefined }
        : undefined,
      relatr:
        relatrEnabled &&
        (relatrPubkey().trim() || parsedRelatrRelays.length > 0)
          ? {
              pubkey: relatrPubkey().trim() || undefined,
              relays: parsedRelatrRelays,
            }
          : undefined,
      openRanking: openRankingEnabled
        ? { provider: openRankingProvider().trim() || undefined }
        : undefined,
      lookupProviders:
        enabledProviders.length > 0
          ? enabledProviders
          : DEFAULT_LOOKUP_PROVIDERS,
      blossomProxy: blossomProxy().trim() || undefined,
      autoPinMedia: autoPinMedia(),
      autoTrustMedia: autoTrustMedia(),
    };

    // Show success message before reload
    setSaveSuccess(true);

    // Update config (this will trigger a page reload)
    setTimeout(() => {
      updateConfig(updates);
    }, 500);
  };

  const handleReset = () => {
    // Show success message before reload
    setSaveSuccess(true);

    // Reset config (this will trigger a page reload)
    setTimeout(() => {
      resetConfig();
    }, 500);
  };

  const handleCancel = () => {
    props.onClose();
  };

  return (
    <div class={`modal ${props.isOpen ? "modal-open" : ""}`}>
      <div class="modal-box max-w-2xl max-h-[90vh] overflow-y-auto overflow-x-hidden">
        <h3 class="font-bold text-lg mb-4">NostrDB Configuration</h3>

        <div class="space-y-6 w-full">
          {/* Local Relays */}
          <fieldset class="w-full min-w-0">
            <label class="label">
              <span class="label-text font-semibold">Local Relay URLs</span>
              <span class="label-text-alt text-base-content/60">Optional</span>
            </label>
            <textarea
              placeholder="ws://localhost:8080&#10;ws://localhost:8081"
              class="textarea textarea-bordered w-full"
              rows={3}
              value={localRelays()}
              onInput={(e) => setLocalRelays(e.currentTarget.value)}
            />
            <div class="text-xs text-base-content/60">
              One relay URL per line. Leave empty to use the default
              (ws://localhost:4869).
            </div>
          </fieldset>

          {/* Blossom Proxy */}
          <fieldset class="w-full min-w-0">
            <label class="label">
              <span class="label-text font-semibold">Blossom Proxy URL</span>
              <span class="label-text-alt text-base-content/60">Optional</span>
            </label>
            <input
              type="text"
              placeholder="http://localhost:24242"
              class="input input-bordered w-full"
              value={blossomProxy()}
              onInput={(e) => setBlossomProxy(e.currentTarget.value)}
            />
            <div class="text-xs text-base-content/60">
              Blossom proxy server URL for caching blossom files. A server on
              localhost:24242 is detected automatically.
            </div>
          </fieldset>

          {/* Media pins */}
          <fieldset class="w-full min-w-0 space-y-1">
            <label class="label cursor-pointer justify-start gap-3">
              <input
                type="checkbox"
                class="toggle"
                checked={autoPinMedia()}
                onChange={(e) => setAutoPinMedia(e.currentTarget.checked)}
              />
              <span class="label-text font-semibold">
                Pin media without hashes
              </span>
            </label>
            <div class="text-xs text-base-content/60">
              The first time media without a hash loads, its hash is pinned to
              its URL and the file is cached by the Blossom proxy, like trusting
              an SSH host key on first use. Media whose hash doesn't match can
              be trusted and pinned from its error placeholder.
            </div>
            <label class="label cursor-pointer justify-start gap-3 pt-2">
              <input
                type="checkbox"
                class="toggle"
                checked={autoTrustMedia()}
                onChange={(e) => setAutoTrustMedia(e.currentTarget.checked)}
              />
              <span class="label-text font-semibold">
                Trust media that loads successfully
              </span>
            </label>
            <div class="text-xs text-base-content/60">
              When a file doesn't match its hash but its server answered without
              an error, pin and cache it without asking. Web pages served in
              place of a file are never pinned, and a pinned file that changes
              always asks.
            </div>
            <div class="flex flex-wrap items-center gap-3 text-sm text-base-content/70">
              <span>
                {pinCount()} pinned {pinCount() === 1 ? "URL" : "URLs"}
              </span>
              <button
                type="button"
                class="btn btn-sm"
                disabled={pinCount() === 0}
                onClick={exportPins}
                title="Download the pins as a CSV of URL hashes and file hashes"
              >
                Export CSV
              </button>
              <label
                class="btn btn-sm"
                title="Trust the pins in a CSV exported from this or another app"
              >
                Import CSV
                <input
                  type="file"
                  accept=".csv,text/csv"
                  class="hidden"
                  onChange={(e) => {
                    const file = e.currentTarget.files?.[0];
                    e.currentTarget.value = "";
                    if (file) void importPins(file);
                  }}
                />
              </label>
              <button
                type="button"
                class="btn btn-sm"
                disabled={pinCount() === 0}
                onClick={async () => {
                  if (!confirm("Forget every media URL pinned to a hash?"))
                    return;
                  await clearBlobPins();
                  setPinCount(listBlobPins().length);
                  setPinMessage(undefined);
                }}
              >
                Forget all pins
              </button>
            </div>
            <Show when={pinMessage()}>
              <div class="text-sm text-base-content/70" role="status">
                {pinMessage()}
              </div>
            </Show>
          </fieldset>

          {/* Lookup Providers */}
          <div class="divider">Lookup Providers</div>

          <div class="text-xs text-base-content/70">
            Username resolution providers are tried in order from top to bottom.
            Use the arrow buttons to reorder and toggle switches to
            enable/disable.
          </div>

          <div class="space-y-2 w-full">
            <For each={providers()}>
              {(provider, index) => (
                <div
                  class={`border rounded-lg p-2 w-full ${!provider.enabled ? "opacity-50" : ""}`}
                >
                  <div class="flex items-center gap-2 w-full">
                    {/* Reorder buttons */}
                    <div class="flex flex-col shrink-0">
                      <button
                        class="btn btn-ghost btn-xs"
                        disabled={index() === 0}
                        onClick={() => moveProviderUp(index())}
                        title="Move up"
                      >
                        ↑
                      </button>
                      <button
                        class="btn btn-ghost btn-xs"
                        disabled={index() === providers().length - 1}
                        onClick={() => moveProviderDown(index())}
                        title="Move down"
                      >
                        ↓
                      </button>
                    </div>

                    {/* Provider info */}
                    <div class="flex-1 min-w-0">
                      <div class="font-semibold">{provider.name}</div>
                      <div class="label-text-alt">{provider.description}</div>
                    </div>

                    {/* Expand button (only for providers with settings) */}
                    <Show when={provider.id !== "local"}>
                      <button
                        class="btn btn-ghost btn-sm flex-shrink-0"
                        onClick={() => toggleExpanded(provider.id)}
                      >
                        {expandedProvider() === provider.id ? "▼" : "▶"}
                      </button>
                    </Show>

                    {/* Enable toggle */}
                    <input
                      type="checkbox"
                      class="toggle flex-shrink-0"
                      checked={provider.enabled}
                      onChange={(e) =>
                        toggleProvider(provider.id, e.currentTarget.checked)
                      }
                    />
                  </div>

                  {/* Provider-specific settings */}
                  <Show
                    when={
                      expandedProvider() === provider.id && provider.enabled
                    }
                  >
                    <div class="mt-2 pl-8 space-y-2 border-t pt-2">
                      {/* Primal settings */}
                      <Show when={provider.id === "primal"}>
                        <fieldset class="w-full min-w-0">
                          <label class="label">
                            <span class="label-text">
                              Primal Cache Server URL
                            </span>
                            <span class="label-text-alt">Optional</span>
                          </label>
                          <input
                            type="text"
                            placeholder="wss://cache2.primal.net/v1"
                            class="input input-bordered w-full"
                            value={primalCache()}
                            onInput={(e) =>
                              setPrimalCache(e.currentTarget.value)
                            }
                          />
                          <div class="text-xs text-base-content/60">
                            Override the default Primal cache server
                          </div>
                        </fieldset>
                      </Show>

                      {/* Remote NIP-50 relay settings */}
                      <Show when={provider.id === "nip50"}>
                        <fieldset class="w-full min-w-0">
                          <label class="label">
                            <span class="label-text">Relay URL</span>
                            <span class="label-text-alt">Optional</span>
                          </label>
                          <input
                            type="text"
                            placeholder={DEFAULT_NIP50_RELAY}
                            class="input input-bordered w-full"
                            value={nip50Relay()}
                            onInput={(e) =>
                              setNip50Relay(e.currentTarget.value)
                            }
                          />
                          <div class="text-xs text-base-content/60">
                            A relay that supports NIP-50 search, used for user
                            search. Leave empty to use {DEFAULT_NIP50_RELAY}.
                          </div>
                        </fieldset>
                      </Show>

                      {/* Relatr settings */}
                      <Show when={provider.id === "relatr"}>
                        <fieldset class="w-full min-w-0">
                          <label class="label">
                            <span class="label-text">Relatr Server Pubkey</span>
                            <span class="label-text-alt">Optional</span>
                          </label>
                          <input
                            type="text"
                            placeholder="npub1... or hex pubkey"
                            class="input input-bordered w-full font-mono"
                            value={relatrPubkey()}
                            onInput={(e) =>
                              setRelatrPubkey(e.currentTarget.value)
                            }
                          />
                          <div class="text-xs text-base-content/60">
                            Public key of the Relatr server. Leave empty to use
                            the default server.
                          </div>
                        </fieldset>

                        <fieldset class="w-full min-w-0">
                          <label class="label">
                            <span class="label-text">Relatr Relay URLs</span>
                            <span class="label-text-alt">Optional</span>
                          </label>
                          <textarea
                            placeholder="wss://relay1.example.com&#10;wss://relay2.example.com"
                            class="textarea textarea-bordered w-full"
                            rows={3}
                            value={relatrRelays()}
                            onInput={(e) =>
                              setRelatrRelays(e.currentTarget.value)
                            }
                          />
                          <div class="text-xs text-base-content/60">
                            One relay URL per line to reach the Relatr server.
                            Leave empty to use the default.
                          </div>
                        </fieldset>
                      </Show>

                      {/* Open Ranking settings */}
                      <Show when={provider.id === "openranking"}>
                        <fieldset class="w-full min-w-0">
                          <label class="label">
                            <span class="label-text">Provider URL</span>
                            <span class="label-text-alt">Optional</span>
                          </label>
                          <input
                            type="text"
                            list="open-ranking-providers"
                            placeholder={DEFAULT_OPEN_RANKING_PROVIDER_URL}
                            class="input input-bordered w-full"
                            value={openRankingProvider()}
                            onInput={(e) =>
                              setOpenRankingProvider(e.currentTarget.value)
                            }
                          />
                          <datalist id="open-ranking-providers">
                            <For each={OPEN_RANKING_PROVIDER_URLS}>
                              {(url) => <option value={url} />}
                            </For>
                          </datalist>
                          <div class="text-xs text-base-content/60">
                            Base URL of an Open Ranking (ORE) provider. Choose a
                            known provider or enter a custom URL.
                          </div>
                        </fieldset>
                      </Show>
                    </div>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </div>

        {/* Success Message */}
        <Show when={saveSuccess()}>
          <div class="alert alert-success mt-4">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              class="stroke-current shrink-0 h-6 w-6"
              fill="none"
              viewBox="0 0 24 24"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
            <span>Configuration saved successfully!</span>
          </div>
        </Show>

        {/* Action Buttons */}
        <div class="modal-action">
          <button class="btn btn-ghost" onClick={handleReset}>
            Reset to Defaults
          </button>
          <button class="btn btn-ghost" onClick={handleCancel}>
            Cancel
          </button>
          <button class="btn btn-primary" onClick={handleSave}>
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
