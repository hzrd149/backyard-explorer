import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import { MAX_SYNC_MONITORS } from "../../services/SyncConfig";
import {
  discoverSyncMonitors,
  syncMonitors$,
} from "../../services/SyncMonitors";
import { use$ } from "../../services/Reactive";
import UserName from "../UserName";

export default function MonitorPickerDialog(props: {
  selected: string[];
  apply: (keys: string[]) => void;
  close: () => void;
}) {
  let dialog!: HTMLDialogElement;
  const [selection, setSelection] = createSignal([...props.selected]);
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
            {selection().length} of {MAX_SYNC_MONITORS} selected. Leave empty to
            disable.
          </p>
        </div>
        <div class="min-h-0 space-y-3 overflow-y-auto">
          <For each={keys()}>
            {(key) => {
              const checked = () => selection().includes(key);
              const frequency = () =>
                monitors()?.find((m) => m.event.pubkey === key)?.frequency;
              return (
                <label class="flex items-center gap-3">
                  <input
                    type="checkbox"
                    class="checkbox"
                    checked={checked()}
                    disabled={
                      !checked() && selection().length >= MAX_SYNC_MONITORS
                    }
                    onChange={(e) =>
                      setSelection(
                        e.currentTarget.checked
                          ? [...selection(), key]
                          : selection().filter((k) => k !== key),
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
                    <code class="block break-all text-xs opacity-60">
                      {key}
                    </code>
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
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-primary"
            onClick={() => {
              props.apply(selection());
              dialog.close();
            }}
          >
            Apply
          </button>
        </div>
      </div>
    </dialog>
  );
}
