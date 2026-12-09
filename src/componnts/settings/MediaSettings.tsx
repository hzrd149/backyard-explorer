import { createSignal, For, Show } from "solid-js";
import type { SetStoreFunction } from "solid-js/store";
import {
  blobPinsToCsv,
  clearBlobPins,
  listBlobPins,
  parseBlobPinsCsv,
  saveBlobPins,
} from "../../services/BlobPins";
import type { SettingsDraft } from "./SettingsDraft";
import { Field, SettingsGroup, ToggleField } from "./SettingsFields";
import {
  forgetMediaOrigin,
  learnedMediaOrigins,
  validProxyTemplate,
} from "../../services/MediaCorsProxy";
import { ServerInput } from "./ServerInputs";
import { getDetectedBlossomProxy } from "../../services/ConfigService";

export default function MediaSettings(props: {
  draft: SettingsDraft;
  setDraft: SetStoreFunction<SettingsDraft>;
}) {
  const [pinMessage, setPinMessage] = createSignal<string>();
  const [exporting, setExporting] = createSignal(false);
  const [invalidTemplate, setInvalidTemplate] = createSignal(false);

  // Pins are never read in full except here, when asked to export them
  const exportPins = async () => {
    setExporting(true);
    try {
      const pins = await listBlobPins();
      if (!pins.length) {
        setPinMessage("There are no pins to export.");
        return;
      }
      const blob = new Blob([blobPinsToCsv(pins)], { type: "text/csv" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `media-pins-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setPinMessage(
        `Exported ${pins.length} ${pins.length === 1 ? "pin" : "pins"}.`,
      );
    } catch (error) {
      setPinMessage(
        `Couldn't export pins: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setExporting(false);
    }
  };

  const importPins = async (file: File) => {
    try {
      const { pins, skipped } = parseBlobPinsCsv(await file.text());
      await saveBlobPins(pins);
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

  const forgetPins = async () => {
    if (!confirm("Forget every media URL pinned to a hash?")) return;
    try {
      await clearBlobPins();
      setPinMessage("Every pin was forgotten.");
    } catch (error) {
      setPinMessage(
        `Couldn't forget pins: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return (
    <>
      <SettingsGroup
        title="Blossom proxy"
        description="A Blossom server that caches media files by hash, so media keeps loading after its original server goes away. A server on localhost:24242 is detected automatically."
      >
        <ServerInput
          kind="http"
          value={props.draft.blossomProxy}
          onChange={(url) => props.setDraft("blossomProxy", url)}
          defaultValue={getDetectedBlossomProxy()}
          defaultBadge="Detected"
          emptyText="No proxy. Media loads straight from the servers it was posted to."
          placeholder="https://blossom.example.com"
          label="Blossom proxy URL"
        />
      </SettingsGroup>

      <SettingsGroup
        title="Media CORS proxy"
        description="When the browser cannot read media for caching or pinning, retry through this proxy. The proxy receives the media URL."
      >
        <Field
          label="CORS proxy template"
          optional
          hint={"Use {url} for the encoded media URL. Leave blank to disable."}
        >
          <input
            class="input w-full"
            type="text"
            value={props.draft.corsProxyTemplate}
            placeholder="https://proxy.example/fetch?url={url}"
            aria-invalid={invalidTemplate()}
            onInput={(e) => {
              const value = e.currentTarget.value.trim();
              const invalid = !!value && !validProxyTemplate(value);
              setInvalidTemplate(invalid);
              if (!invalid) props.setDraft("corsProxyTemplate", value);
            }}
          />
        </Field>
        <Show when={invalidTemplate()}>
          <p class="text-sm text-error" role="alert">
            Not saved. Enter an HTTP(S) URL with one {"{url}"} in its path or
            query.
          </p>
        </Show>
        <Show when={learnedMediaOrigins().length}>
          <details class="collapse collapse-arrow border border-base-300 bg-base-100">
            <summary class="collapse-title font-semibold">
              Origins that need the proxy ({learnedMediaOrigins().length})
            </summary>
            <div class="collapse-content space-y-2">
              <p class="text-sm">
                Media from these origins is fetched through the proxy first.
                Direct access is checked again after a week.
              </p>
              <For each={learnedMediaOrigins()}>
                {(origin) => (
                  <div class="flex items-center justify-between gap-2">
                    <span class="break-all">{origin}</span>
                    <button
                      type="button"
                      class="btn btn-sm"
                      aria-label={`Forget ${origin}`}
                      onClick={() => forgetMediaOrigin(origin)}
                    >
                      Forget
                    </button>
                  </div>
                )}
              </For>
            </div>
          </details>
        </Show>
      </SettingsGroup>
      <SettingsGroup
        title="Media pins"
        description="Media URLs are pinned to the hash of the file they served, so a changed file is noticed instead of shown."
      >
        <ToggleField
          label="Pin media without hashes"
          checked={props.draft.autoPinMedia}
          onChange={(checked) => props.setDraft("autoPinMedia", checked)}
        >
          The first time media without a hash loads, its hash is pinned to its
          URL and the file is cached by the Blossom proxy, like trusting an SSH
          host key on first use. Media whose hash doesn't match can be trusted
          and pinned from its error placeholder.
        </ToggleField>
        <ToggleField
          label="Trust media that loads successfully"
          checked={props.draft.autoTrustMedia}
          onChange={(checked) => props.setDraft("autoTrustMedia", checked)}
        >
          When a file doesn't match its hash but its server answered without an
          error, pin and cache it without asking. Web pages served in place of a
          file are never pinned, and a pinned file that changes always asks.
        </ToggleField>
      </SettingsGroup>

      <SettingsGroup
        title="Pinned media"
        description="Each URL's pin is looked up when the URL is shown, so the full list is only read to export it. These actions take effect immediately."
      >
        <div class="flex flex-wrap gap-3">
          <button
            type="button"
            class="btn"
            disabled={exporting()}
            onClick={() => void exportPins()}
            title="Download the pins as a CSV of URL hashes and file hashes"
          >
            <Show when={exporting()}>
              <span class="loading loading-spinner" />
            </Show>
            Export CSV
          </button>
          <label
            class="btn"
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
            class="btn btn-error btn-outline"
            onClick={forgetPins}
          >
            Forget all pins
          </button>
        </div>
        <Show when={pinMessage()}>
          <div class="text-sm text-base-content/70" role="status">
            {pinMessage()}
          </div>
        </Show>
      </SettingsGroup>
    </>
  );
}
