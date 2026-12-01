import { For, Show, createSignal, onCleanup } from "solid-js";
import type { ProfilePointer } from "applesauce-core/helpers";
import ProfileCard from "./events/ProfileCard";
import { getUser, LOAD_TIMEOUT } from "../services/Nostr";
import { use$ } from "../services/Reactive";

interface ProfileLookupResultsProps {
  profiles: ProfilePointer[];
  isLoading: boolean;
  error: string | null;
}

export default function ProfileLookupResults(props: ProfileLookupResultsProps) {
  return (
    <div class="w-full max-w-4xl mx-auto">
      <h2 class="text-2xl font-bold mb-4">Profile Lookup Results</h2>

      {props.isLoading && (
        <div class="flex justify-center items-center py-8">
          <span class="loading loading-spinner loading-lg"></span>
          <span class="ml-2">Searching profiles...</span>
        </div>
      )}

      {props.error && (
        <div class="alert alert-error">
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
              d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <span>{props.error}</span>
        </div>
      )}

      {!props.isLoading && !props.error && props.profiles.length === 0 && (
        <div class="alert alert-info">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            class="stroke-current shrink-0 w-6 h-6"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="2"
              d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
            ></path>
          </svg>
          <span>No profiles found</span>
        </div>
      )}

      {!props.isLoading && !props.error && props.profiles.length > 0 && (
        <div class="grid gap-4">
          <div class="text-sm text-base-content/70 mb-2">
            Found {props.profiles.length} profile(s)
          </div>
          <For each={props.profiles}>
            {(pointer) => <ProfileLookupRow pointer={pointer} />}
          </For>
        </div>
      )}
    </div>
  );
}

/** One found user, shown once their profile loads from the store */
function ProfileLookupRow(props: { pointer: ProfilePointer }) {
  // The pointer's relay hints say where the lookup provider found them
  const profile = use$(() => getUser(props.pointer).profile$);
  const [gaveUp, setGaveUp] = createSignal(false);
  const timer = setTimeout(() => setGaveUp(true), LOAD_TIMEOUT);
  onCleanup(() => clearTimeout(timer));

  return (
    <Show
      when={profile()}
      fallback={
        <div class="card bg-base-100 shadow-sm border border-base-300">
          <div class="card-body p-4">
            <div class="flex items-center gap-4">
              <div class="avatar placeholder">
                <div class="bg-neutral text-neutral-content rounded-full w-12">
                  <span class="text-xs">?</span>
                </div>
              </div>
              <div class="flex-1">
                <Show
                  when={gaveUp()}
                  fallback={
                    <div class="flex items-center gap-2">
                      <span class="loading loading-spinner loading-sm"></span>
                      <span class="font-mono text-sm text-base-content/70">
                        {props.pointer.pubkey}
                      </span>
                    </div>
                  }
                >
                  <div class="text-sm text-base-content/70">
                    No profile data available
                  </div>
                  <div class="font-mono text-xs text-base-content/50 mt-1">
                    {props.pointer.pubkey}
                  </div>
                </Show>
              </div>
            </div>
          </div>
        </div>
      }
    >
      {(loaded) => <ProfileCard profile={loaded().event} />}
    </Show>
  );
}
