import {
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from "solid-js";
import { Dynamic } from "solid-js/web";
import { createStore, unwrap, type SetStoreFunction } from "solid-js/store";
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
import {
  defaultSyncDestination,
  syncConfigFromDraft,
} from "./SyncSettingsDraft";
import {
  defaultSyncConfig,
  loadSyncConfig,
  saveSyncConfig,
} from "../../services/SyncConfig";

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
];

/** Whether a sync holds the cross-tab sync lock, so a reload would stop it */
async function isSyncRunning(): Promise<boolean> {
  try {
    const state = await navigator.locks?.query();
    return !!state?.held?.some((lock) => lock.name === "backyard-sync");
  } catch {
    return false;
  }
}

/** Confirms reloading the app when that would stop a running sync */
async function confirmStopSync(): Promise<boolean> {
  return (
    !(await isSyncRunning()) ||
    confirm("A sync is running. Saving reloads the app and stops it. Save?")
  );
}

const SAVED_FLAG = "backyard-settings-saved";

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

  const initial = draftFromConfig(
    getConfig(),
    loadSyncConfig(defaultSyncDestination(getConfig().localRelays ?? [])),
  );
  const initialJson = JSON.stringify(initial);
  const [draft, setDraft] = createStore<SettingsDraft>(
    structuredClone(initial),
  );
  // Stringifying the store reads every field, so any edit recomputes this
  const isDirty = createMemo(() => JSON.stringify(draft) !== initialJson);

  const [saving, setSaving] = createSignal(false);
  const [savedNotice, setSavedNotice] = createSignal(false);
  const [saveError, setSaveError] = createSignal<string>();

  // Saving reloads the page, so the notice is shown by the reloaded page
  onMount(() => {
    if (sessionStorage.getItem(SAVED_FLAG)) {
      sessionStorage.removeItem(SAVED_FLAG);
      setSavedNotice(true);
      const timer = setTimeout(() => setSavedNotice(false), 4000);
      onCleanup(() => clearTimeout(timer));
    }
  });

  const category = () => CATEGORIES.find((c) => c.id === props.section);
  /** The category shown: on wide screens one is always shown */
  const shown = () => category() ?? (isWide() ? CATEGORIES[0] : undefined);

  const confirmDiscard = () =>
    !isDirty() || confirm("Discard your unsaved settings changes?");

  const back = () => {
    // On narrow screens a category goes back to the list of categories
    if (!isWide() && category()) props.backTo("");
    else if (confirmDiscard()) props.backTo(undefined);
  };

  // Tabs replace each other on wide screens, but drill in on narrow ones
  const select = (id: string) => {
    if (id === shown()?.id) return;
    props.open(id, isWide() ? "replace" : "push");
  };

  const save = async () => {
    const values = unwrap(draft);
    setSaveError(undefined);
    // Sync options are stored on their own; check them before anything is saved
    let syncConfig;
    if (JSON.stringify(values.sync) !== JSON.stringify(initial.sync)) {
      try {
        syncConfig = syncConfigFromDraft(
          values.sync,
          loadSyncConfig(),
          defaultSyncDestination(values.localRelays),
        );
      } catch (error) {
        setSaveError(
          `Sync: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
    }
    if (!(await confirmStopSync())) return;

    setSaving(true);
    sessionStorage.setItem(SAVED_FLAG, "1");
    if (syncConfig) saveSyncConfig(syncConfig);
    updateConfig(configFromDraft(values));
  };

  const discard = () => {
    setDraft(structuredClone(initial));
    setSaveError(undefined);
  };

  const reset = async () => {
    if (
      !confirm(
        "Reset all settings to their defaults? Pinned media and the people you sync are kept.",
      )
    )
      return;
    if (!(await confirmStopSync())) return;
    setSaving(true);
    sessionStorage.setItem(SAVED_FLAG, "1");
    saveSyncConfig({
      ...defaultSyncConfig(defaultSyncDestination([])),
      sources: loadSyncConfig().sources,
    });
    resetConfig();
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
  // cover the footer's buttons on phones, and isn't needed in settings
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
              onClick={() => void reset()}
              disabled={saving()}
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

              {/* Settings apply on save, which reloads the app. The footer is
                  always shown so nothing moves when changes are made */}
              <footer class="shrink-0 border-t border-base-300 bg-base-100 pb-[env(safe-area-inset-bottom)]">
                <div class="flex w-full max-w-3xl items-center gap-2 px-4 py-3 sm:gap-3 sm:px-8 lg:px-12">
                  <button
                    type="button"
                    class="btn btn-primary px-4 sm:min-w-24"
                    onClick={() => void save()}
                    disabled={!isDirty() || saving()}
                  >
                    <Show
                      when={saving()}
                      fallback={
                        <Show
                          when={savedNotice() && !isDirty()}
                          fallback="Save"
                        >
                          <Icon path="M5 13l4 4L19 7" />
                          Saved
                        </Show>
                      }
                    >
                      <span class="loading loading-spinner" />
                      Saving
                    </Show>
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost px-3 sm:px-4"
                    onClick={discard}
                    disabled={!isDirty() || saving()}
                  >
                    Discard
                  </button>
                  <span
                    class="min-w-0 text-sm sm:inline"
                    classList={{
                      hidden: !saveError(),
                      truncate: !saveError(),
                      "text-error": !!saveError(),
                      "text-success":
                        !saveError() && savedNotice() && !isDirty(),
                      "text-base-content/60":
                        !saveError() && (!savedNotice() || isDirty()),
                    }}
                    role="status"
                    title={saveError()}
                  >
                    {saveError() ??
                      (isDirty()
                        ? "Unsaved changes. Saving reloads the app."
                        : savedNotice()
                          ? "Settings saved"
                          : "No unsaved changes")}
                  </span>
                </div>
              </footer>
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
