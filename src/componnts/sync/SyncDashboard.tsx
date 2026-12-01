import { For, onCleanup, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import {
  scheduleAutoSync,
  startSync,
  stopSync,
  syncStore,
} from "../../services/SyncController";
import SyncActivity from "./SyncActivity";
import SyncSourcesPanel from "./SyncSourcesPanel";
import { Icon, SYNC_ICON } from "./SyncShared";

const TABS = [
  { id: "", label: "Activity" },
  { id: "sources", label: "Sources" },
] as const;

/**
 * The sync dashboard: mirrors everything tracked people publish into the
 * local relay. Covers the search page, like settings.
 */
export default function SyncDashboard(props: {
  /** The tab in the URL, "" for activity */
  section: string;
  open: (section: string, mode: "push" | "replace") => void;
  backTo: (section: string | undefined) => void;
  /** Opens the sync category of settings */
  openSettings: () => void;
}) {
  const tab = () => TABS.find((t) => t.id === props.section) ?? TABS[0];
  scheduleAutoSync();

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, .dropdown")) return;
    props.backTo(undefined);
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  // The page underneath keeps its place; stop it scrolling behind the dashboard
  const overflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = "hidden";
  onCleanup(() => (document.documentElement.style.overflow = overflow));

  const running = () => !!syncStore.run?.running;
  const panels = {
    "": () => (
      <SyncActivity
        onAddSources={() => props.open("sources", "replace")}
        onOpenSettings={props.openSettings}
      />
    ),
    sources: SyncSourcesPanel,
  };

  return (
    <div
      class="fixed inset-0 z-[60] flex flex-col bg-base-200"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sync-title"
    >
      <header class="flex h-16 shrink-0 items-center gap-2 border-b border-base-300 bg-base-100 px-2 sm:px-4">
        <button
          type="button"
          class="btn btn-ghost gap-1 px-3"
          onClick={() => props.backTo(undefined)}
          aria-label="Back"
        >
          <Icon path="M15 19l-7-7 7-7" />
          <span class="hidden sm:inline">Back</span>
        </button>
        <h1 id="sync-title" class="min-w-0 truncate text-lg font-semibold">
          Sync
        </h1>
      </header>

      {/* The sync action sits in the tab row, clear of window.nostr.js's
          floating connect button in the top right corner */}
      <nav
        class="flex shrink-0 flex-wrap items-center gap-2 border-b border-base-300 bg-base-100 px-2 py-1 sm:px-4"
        aria-label="Sync sections"
      >
        <div role="tablist" class="tabs tabs-border mr-auto">
          <For each={TABS}>
            {(t) => (
              <button
                type="button"
                role="tab"
                class="tab"
                classList={{ "tab-active": tab().id === t.id }}
                aria-selected={tab().id === t.id}
                aria-controls="sync-panel"
                onClick={() => props.open(t.id, "replace")}
              >
                {t.label}
                <Show when={t.id === "sources"}>
                  <span class="badge badge-ghost ml-2">
                    {syncStore.config.sources.length}
                  </span>
                </Show>
              </button>
            )}
          </For>
        </div>
        <button
          type="button"
          class="btn btn-ghost"
          onClick={props.openSettings}
          title="Sync settings"
          aria-label="Sync settings"
        >
          <Icon path="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065zM15 12a3 3 0 11-6 0 3 3 0 016 0z" />
          <span class="hidden sm:inline">Settings</span>
        </button>
        <Show
          when={running()}
          fallback={
            <button
              type="button"
              class="btn btn-primary"
              disabled={syncStore.config.sources.length === 0}
              onClick={() => {
                props.open("", "replace");
                void startSync();
              }}
            >
              <Icon path={SYNC_ICON} />
              Sync now
            </button>
          }
        >
          <button
            type="button"
            class="btn btn-error btn-outline"
            disabled={syncStore.run?.stopping}
            onClick={stopSync}
          >
            <span class="loading loading-spinner" />
            {syncStore.run?.stopping ? "Stopping…" : "Stop"}
          </button>
        </Show>
      </nav>

      <main
        id="sync-panel"
        role="tabpanel"
        class="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        <div class="mx-auto w-full max-w-4xl p-4 sm:p-6 lg:p-10">
          <Dynamic component={panels[tab().id]} />
        </div>
      </main>
    </div>
  );
}
