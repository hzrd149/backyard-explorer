import {
  createEffect,
  on,
  createSignal,
  For,
  onCleanup,
  Show,
  type JSX,
} from "solid-js";
import { Dynamic } from "solid-js/web";
import { createStore, reconcile, type SetStoreFunction } from "solid-js/store";
import {
  getConfig,
  resetConfig,
  updateConfig,
} from "../../services/ConfigService";
import {
  configFromDraft,
  draftFromConfig,
  type SettingsDraft,
} from "./SettingsDraft";
import RelaySettings from "./RelaySettings";
import MediaSettings from "./MediaSettings";
import LookupSettings from "./LookupSettings";
import SyncSettings from "./SyncSettings";
import StorageSettings from "./StorageSettings";
import {
  syncDraftFromConfig,
  syncConfigFromDraft,
  type SyncSettingsDraft,
} from "./SyncSettingsDraft";
import {
  defaultSyncConfig,
  loadSyncConfig,
  saveSyncConfig,
} from "../../services/SyncConfig";
import { storageMap } from "../../services/storage/StorageManager";

interface Category {
  id: string;
  label: string;
  description: string;
  icon: string;
  component: (props: {
    draft: SettingsDraft;
    setDraft: SetStoreFunction<SettingsDraft>;
  }) => JSX.Element;
}

const CATEGORIES: Category[] = [
  {
    id: "relays",
    label: "Relays",
    description: "Where events are read and searched",
    // Server stack
    icon: "M5 12h14M5 12a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v4a2 2 0 01-2 2M5 12a2 2 0 00-2 2v4a2 2 0 002 2h14a2 2 0 002-2v-4a2 2 0 00-2-2m-2-4h.01M17 16h.01",
    component: RelaySettings,
  },
  {
    id: "media",
    label: "Media",
    description: "Blossom caching and pinned media",
    // Photo
    icon: "M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z",
    component: MediaSettings,
  },
  {
    id: "lookup",
    label: "Profile lookup",
    description: "How usernames are resolved",
    // Users
    icon: "M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z",
    component: LookupSettings,
  },
  {
    id: "sync",
    label: "Sync",
    description: "Copying tracked people's events into your local relay",
    // Two arrows chasing each other
    icon: "M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15",
    component: SyncSettings,
  },
  {
    id: "storage",
    label: "Storage",
    description: "Keeping your data on a remote CVM KV server",
    // Cloud
    icon: "M3 15a4 4 0 004 4h9a5 5 0 10-.1-9.999 5.002 5.002 0 10-9.78 2.096A4.001 4.001 0 003 15z",
    component: StorageSettings,
  },
];

/** Whether the viewport is wide enough to show categories beside their content */
function createIsWide() {
  const query = window.matchMedia("(min-width: 768px)");
  const [wide, setWide] = createSignal(query.matches);
  const update = () => setWide(query.matches);
  query.addEventListener("change", update);
  onCleanup(() => query.removeEventListener("change", update));
  return wide;
}

export default function SettingsView(props: {
  /** The category in the URL, "" when none is chosen */
  section: string;
  open: (section: string, mode: "push" | "replace") => void;
  backTo: (section: string | undefined) => void;
}) {
  const isWide = createIsWide();

  const initial = draftFromConfig(getConfig(), loadSyncConfig());
  const [draft, setDraft] = createStore(initial);
  const [saveError, setSaveError] = createSignal<string>();
  const [syncErrors, setSyncErrors] = createStore<
    Partial<Record<keyof SyncSettingsDraft, string>>
  >({});

  createEffect(
    on(
      () => configFromDraft(draft),
      (config) => {
        try {
          updateConfig(config);
          setSaveError(undefined);
        } catch (error) {
          setSaveError(String(error));
        }
      },
      { defer: true },
    ),
  );

  // Validate each edit against the last saved values. An unfinished input
  // must not prevent a different field from saving or overwrite tracked people.
  for (const key of Object.keys(initial.sync) as (keyof SyncSettingsDraft)[]) {
    createEffect(
      on(
        () => draft.sync[key],
        (value) => {
          try {
            const current = loadSyncConfig();
            const next = { ...syncDraftFromConfig(current), [key]: value };
            saveSyncConfig(syncConfigFromDraft(next, current));
            setSyncErrors(key, undefined);
          } catch (error) {
            setSyncErrors(
              key,
              error instanceof Error ? error.message : String(error),
            );
          }
        },
        { defer: true },
      ),
    );
  }

  // Another device's changes arrive after the app started: show them, so the
  // next edit here doesn't save the old values over them
  const showRefreshed = () =>
    setDraft(reconcile(draftFromConfig(getConfig(), loadSyncConfig())));
  onCleanup(storageMap("settings").onRefresh(showRefreshed));
  onCleanup(storageMap("sync").onRefresh(showRefreshed));

  const category = () => CATEGORIES.find((c) => c.id === props.section);
  /** The category shown: on wide screens one is always shown */
  const shown = () => category() ?? (isWide() ? CATEGORIES[0] : undefined);

  const back = () => {
    // On narrow screens a category goes back to the list of categories
    if (!isWide() && category()) props.backTo("");
    else props.backTo(undefined);
  };

  // Tabs replace each other on wide screens, but drill in on narrow ones
  const select = (id: string) => {
    if (id === shown()?.id) return;
    props.open(id, isWide() ? "replace" : "push");
  };

  const reset = () => {
    if (
      !confirm(
        "Reset all settings to their defaults? Pinned media and the people you sync are kept.",
      )
    )
      return;
    saveSyncConfig({
      ...defaultSyncConfig(),
      sources: loadSyncConfig().sources,
    });
    resetConfig();
    setDraft(reconcile(draftFromConfig(getConfig(), loadSyncConfig())));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("input, textarea, select")) return;
    back();
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  // window.nostr.js's floating connect button (a shadow root on <body>) would
  // cover controls on phones, and isn't needed in settings
  const widgets = [...document.body.children].filter(
    (el): el is HTMLElement => el instanceof HTMLElement && !!el.shadowRoot,
  );
  widgets.forEach((el) => (el.style.visibility = "hidden"));
  onCleanup(() => widgets.forEach((el) => (el.style.visibility = "")));

  // The page underneath keeps its place; stop it scrolling behind settings
  const overflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = "hidden";
  onCleanup(() => (document.documentElement.style.overflow = overflow));

  return (
    <div
      class="fixed inset-0 z-[60] flex flex-col bg-base-100"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
    >
      <header class="flex h-16 shrink-0 items-center gap-2 border-b border-base-300 bg-base-100 px-2 sm:px-4">
        <button
          type="button"
          class="btn btn-ghost gap-1 px-3"
          onClick={back}
          aria-label="Back"
        >
          <Icon path="M15 19l-7-7 7-7" />
          <span class="hidden sm:inline">Back</span>
        </button>
        <h1 id="settings-title" class="min-w-0 truncate text-lg font-semibold">
          <Show when={!isWide() && category()} fallback="Settings">
            {(c) => c().label}
          </Show>
        </h1>
      </header>

      <div class="flex min-h-0 flex-1">
        {/* Categories: a sidebar on wide screens, the whole page on narrow ones */}
        <nav
          class="min-h-0 w-full shrink-0 flex-col overflow-y-auto border-base-300 bg-base-100 md:w-64 md:border-r lg:w-72"
          classList={{ flex: !category(), "hidden md:flex": !!category() }}
          aria-label="Settings categories"
        >
          <ul
            class="flex flex-col gap-1 p-2 md:p-3"
            role="tablist"
            aria-orientation="vertical"
          >
            <For each={CATEGORIES}>
              {(c) => {
                const active = () => isWide() && shown()?.id === c.id;
                return (
                  <li>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active()}
                      aria-controls="settings-panel"
                      class="flex w-full items-center gap-3 rounded-box px-3 py-3 text-left transition-colors md:py-2.5"
                      classList={{
                        "bg-primary text-primary-content": active(),
                        "hover:bg-base-200": !active(),
                      }}
                      onClick={() => select(c.id)}
                    >
                      <Icon path={c.icon} />
                      <span class="min-w-0 flex-1">
                        <span class="block font-medium">{c.label}</span>
                        <span
                          class="block text-sm md:hidden"
                          classList={{
                            "text-base-content/60": !active(),
                          }}
                        >
                          {c.description}
                        </span>
                      </span>
                      <Icon path="M9 5l7 7-7 7" class="opacity-50 md:hidden" />
                    </button>
                  </li>
                );
              }}
            </For>
          </ul>

          <div class="mt-auto border-t border-base-300 p-3">
            <button
              type="button"
              class="btn btn-ghost w-full justify-start text-error"
              onClick={reset}
            >
              <Icon path="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              Reset to defaults
            </button>
          </div>
        </nav>

        {/* The chosen category, filling the rest of the page */}
        <Show when={shown()}>
          {(c) => (
            <main
              id="settings-panel"
              role="tabpanel"
              class="flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                {/* Left aligned, at a readable width, with flat sections */}
                <div class="w-full max-w-3xl px-4 py-6 sm:px-8 lg:px-12 lg:py-10">
                  {/* Narrow screens show the category name in the header */}
                  <div class="mb-8 hidden space-y-1 border-b border-base-300 pb-6 md:block">
                    <h2 class="text-2xl font-bold">{c().label}</h2>
                    <p class="text-base-content/70">{c().description}</p>
                  </div>
                  <div class="divide-y divide-base-300">
                    <Dynamic
                      component={c().component}
                      draft={draft}
                      setDraft={setDraft}
                    />
                  </div>
                </div>
              </div>

              <Show
                when={
                  saveError() ||
                  (c().id === "sync" && Object.values(syncErrors).join("; "))
                }
              >
                {(message) => (
                  <p class="px-4 py-2 text-error" role="alert">
                    Could not save: {message()}
                  </p>
                )}
              </Show>
            </main>
          )}
        </Show>
      </div>
    </div>
  );
}

function Icon(props: { path: string; class?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      class={`h-5 w-5 shrink-0 ${props.class ?? ""}`}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      stroke-width="2"
      aria-hidden="true"
    >
      <path stroke-linecap="round" stroke-linejoin="round" d={props.path} />
    </svg>
  );
}
