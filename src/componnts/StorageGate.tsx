import { Show } from "solid-js";
import {
  activeBackendKind,
  remoteConfig,
  retryRemote,
  storageStatus,
  useLocalThisSession,
} from "../services/storage/StorageManager";

/** Shown while waiting for a server this browser has no copy of yet */
export function StorageConnecting() {
  return (
    <Show when={storageStatus().state === "connecting"}>
      <Connecting />
    </Show>
  );
}

function Connecting() {
  const config = remoteConfig();
  return (
    <main class="min-h-screen flex items-center justify-center p-6 bg-base-200">
      <div class="card bg-base-100 shadow max-w-lg w-full">
        <div class="card-body gap-4">
          <h1 class="card-title text-xl">
            <span class="loading loading-spinner" />
            Connecting to your storage server…
          </h1>
          <p class="text-sm break-all">{config?.relays.join(", ")}</p>
          <div class="card-actions justify-end">
            <button class="btn" onClick={useLocalThisSession}>
              Use this browser's data for now
            </button>
          </div>
        </div>
      </div>
    </main>
  );
}

/** Shown instead of the app when its storage couldn't be loaded */
export default function StorageGate(props: { error: unknown }) {
  const remote = activeBackendKind() === "cvm" ? remoteConfig() : undefined;
  const message = () =>
    props.error instanceof Error ? props.error.message : String(props.error);

  return (
    <main class="min-h-screen flex items-center justify-center p-6 bg-base-200">
      <div class="card bg-base-100 shadow max-w-lg w-full">
        <div class="card-body gap-4">
          <h1 class="card-title text-xl">
            <Show when={remote} fallback="Couldn't open this browser's storage">
              Couldn't reach your storage server
            </Show>
          </h1>
          <Show
            when={remote}
            fallback={
              <p>
                Backyard Explorer keeps its data in IndexedDB, which couldn't be
                opened. Close other Backyard Explorer tabs, then try again.
              </p>
            }
          >
            {(config) => (
              <>
                <p>
                  Your settings, sync sources and pins are on a CVM KV server
                  that didn't answer.
                </p>
                <dl class="text-sm grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                  <dt class="opacity-70">Server</dt>
                  <dd class="font-mono break-all">{config().pubkey}</dd>
                  <dt class="opacity-70">Relays</dt>
                  <dd class="break-all">{config().relays.join(", ")}</dd>
                </dl>
              </>
            )}
          </Show>
          <div role="alert" class="alert alert-error text-sm break-words">
            {message()}
          </div>
          <div class="card-actions justify-end flex-wrap">
            <Show when={remote}>
              <button class="btn" onClick={useLocalThisSession}>
                Use this browser's data for now
              </button>
            </Show>
            <button class="btn btn-primary" onClick={retryRemote}>
              Try again
            </button>
          </div>
          <Show when={remote}>
            <p class="text-sm opacity-70">
              Using this browser's data lasts until the tab is closed; changes
              made meanwhile stay in this browser.
            </p>
          </Show>
        </div>
      </div>
    </main>
  );
}
