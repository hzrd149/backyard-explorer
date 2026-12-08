import { createMemo, For, onMount, Show } from "solid-js";
import { MAX_SYNC_MONITORS } from "../../services/SyncConfig";
import {
  discoverSyncMonitors,
  syncMonitors$,
} from "../../services/SyncMonitors";
import { getUser } from "../../services/Nostr";
import { use$ } from "../../services/Reactive";
import UserName from "../UserName";

export default function MonitorPickerDialog(props: {
  selected: string[];
  apply: (keys: string[]) => void;
  close: () => void;
}) {
  let dialog!: HTMLDialogElement;
  const status = use$(discoverSyncMonitors);
  const monitors = use$(() => syncMonitors$);
  // Keep saved keys available even if their announcements haven't loaded.
  const keys = createMemo(() => [
    ...new Set([
      ...props.selected,
      ...(monitors() ?? []).map((m) => m.event.pubkey),
    ]),
  ]);
  onMount(() => dialog.showModal());

  return (
    <dialog
      ref={dialog}
      class="modal"
      aria-labelledby="monitor-picker-title"
      onClose={props.close}
      on:keydown={(e) => {
        if (e.key === "Escape") e.stopPropagation();
      }}
      onClick={(e) => {
        if (e.target === dialog) dialog.close();
      }}
    >
      <div class="modal-box flex max-h-[85dvh] flex-col gap-4">
        <div>
          <h3 id="monitor-picker-title" class="text-lg font-semibold">
            Choose trusted relay monitors
          </h3>
          <p class="text-sm opacity-70" role="status">
            {props.selected.length} of {MAX_SYNC_MONITORS} selected. Leave empty
            to disable.
          </p>
        </div>
        <div class="min-h-0 space-y-3 overflow-y-auto">
          <For each={keys()}>
            {(key) => {
              const checked = () => props.selected.includes(key);
              // The key only shows when no profile name stands in for it
              const profile = use$(() => getUser(key).profile$);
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
                      props.apply(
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
                    <Show when={!profile()?.displayName}>
                      <code class="block break-all text-xs opacity-60">
                        {key}
                      </code>
                    </Show>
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
        </div>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn" onClick={() => dialog.close()}>
            Done
          </button>
        </div>
      </div>
    </dialog>
  );
}
