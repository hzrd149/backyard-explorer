import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { hideSignerWidget } from "../../services/SignerWidget";
import {
  runningJob,
  scheduleAutoSync,
  syncStore,
} from "../../services/SyncController";
import { describeSource, sourceKey } from "../../services/SyncPointers";
import type { SourceConfig } from "../../services/SyncTypes";
import SyncAddSource from "./SyncAddSource";
import SyncOverview from "./SyncOverview";
import SyncSourceView from "./SyncSourceView";
import {
  createNow,
  findSourceByKey,
  formatCount,
  formatRelative,
  Icon,
  kindOf,
  SETTINGS_ICON,
  SourceAvatar,
  type SourceKind,
  sourcePubkeys,
  SourceTitle,
  SYNC_ICON,
} from "./SyncShared";

/** The section in the URL that opens the add form */
const ADD = "add";

const GROUPS: [SourceKind, string][] = [
  ["people", "People"],
  ["follows", "Follows"],
  ["lists", "Lists"],
];

/** Sources are filterable once there are more than this many */
const FILTER_AFTER = 8;

/**
 * The sync dashboard: every source down the side, and the overview or the
 * chosen source's stats, syncs and live feed beside it. Covers the search
 * page, like settings.
 */
export default function SyncDashboard(props: {
  /** The section in the URL: "" for the overview, "add", or a source key */
  section: string;
  open: (section: string, mode: "push" | "replace") => void;
  backTo: (section: string | undefined) => void;
  /** Opens the sync category of settings */
  openSettings: () => void;
}) {
  scheduleAutoSync();
  const now = createNow();
  /** The source list on narrow screens, where it slides over the page */
  const [drawer, setDrawer] = createSignal(false);

  const source = () => findSourceByKey(props.section);
  const view = () =>
    props.section === ADD ? "add" : source() ? "source" : "overview";

  const select = (section: string) => {
    setDrawer(false);
    if (section !== props.section) props.open(section, "replace");
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, .dropdown")) return;
    if (drawer()) setDrawer(false);
    else props.backTo(undefined);
  };
  window.addEventListener("keydown", onKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onKeyDown));

  // The page underneath keeps its place; stop it scrolling behind the dashboard
  const overflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = "hidden";
  onCleanup(() => (document.documentElement.style.overflow = overflow));

  // The floating signer button would cover the last rows, but relays that ask
  // to authenticate need it
  createEffect(() => {
    if (!syncStore.config.relayAuth) onCleanup(hideSignerWidget());
  });

  let main: HTMLElement | undefined;
  createEffect(
    on(
      () => props.section,
      () => main?.scrollTo({ top: 0 }),
      { defer: true },
    ),
  );

  return (
    <div
      class="fixed inset-0 z-[60] flex flex-col bg-base-200"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sync-title"
    >
      {/* Nothing sits on the right of the header: window.nostr.js puts its
          floating connect button in that corner */}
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
        <button
          type="button"
          class="btn btn-ghost gap-2 lg:hidden"
          aria-expanded={drawer()}
          aria-controls="sync-sources"
          onClick={() => setDrawer(true)}
        >
          <Icon path="M4 6h16M4 12h16M4 18h16" />
          Sources
          <Show when={syncStore.jobs.some((job) => job.running)}>
            <span class="loading loading-spinner" />
          </Show>
        </button>
      </header>

      <div class="relative flex min-h-0 flex-1">
        <Show when={drawer()}>
          <button
            type="button"
            class="fixed inset-0 z-[70] bg-black/40 lg:hidden"
            aria-label="Close sources"
            onClick={() => setDrawer(false)}
          />
        </Show>
        <aside
          id="sync-sources"
          class="w-80 max-w-[85vw] shrink-0 flex-col border-r border-base-300 bg-base-100 lg:static lg:flex"
          classList={{
            "fixed inset-y-0 left-0 z-[80] flex shadow-xl": drawer(),
            hidden: !drawer(),
          }}
          aria-label="Sync sources"
        >
          <Sidebar
            section={props.section}
            view={view()}
            now={now()}
            select={select}
            openSettings={props.openSettings}
          />
        </aside>

        <main
          ref={main}
          class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain"
        >
          <div class="mx-auto w-full max-w-6xl p-4 sm:p-6 lg:p-8">
            <Show when={view() === "add"}>
              <SyncAddSource onAdded={(key) => select(key)} />
            </Show>
            <Show when={view() === "overview"}>
              <SyncOverview
                now={now()}
                openSource={select}
                openAdd={() => select(ADD)}
                openSettings={props.openSettings}
              />
            </Show>
            {/* Keyed, so each source starts with fresh local state */}
            <Show when={view() === "source" && source()} keyed>
              {(current) => (
                <SyncSourceView
                  source={current}
                  now={now()}
                  openSource={select}
                  onRemoved={() => select("")}
                />
              )}
            </Show>
          </div>
          {/* Room to scroll the last rows clear of the signer button */}
          <Show when={syncStore.config.relayAuth}>
            <div class="h-16" />
          </Show>
        </main>
      </div>
    </div>
  );
}

function Sidebar(props: {
  section: string;
  view: "overview" | "add" | "source";
  now: number;
  select: (section: string) => void;
  openSettings: () => void;
}) {
  const [filter, setFilter] = createSignal("");
  const running = () => syncStore.jobs.filter((job) => job.running).length;

  const groups = createMemo(() => {
    const text = filter().trim().toLowerCase();
    const matches = (source: SourceConfig) =>
      !text ||
      (source.label ?? "").toLowerCase().includes(text) ||
      describeSource(source).toLowerCase().includes(text);
    return GROUPS.map(([kind, title]) => ({
      kind,
      title,
      sources: syncStore.config.sources
        .filter((source) => kindOf(source) === kind && matches(source))
        .sort((a, b) => (a.label ?? "").localeCompare(b.label ?? "")),
    })).filter((group) => group.sources.length);
  });

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <nav class="min-h-0 flex-1 overflow-y-auto p-2">
        <ul class="menu w-full gap-1">
          <li>
            <button
              type="button"
              classList={{ "menu-active": props.view === "overview" }}
              aria-current={props.view === "overview" ? "page" : undefined}
              onClick={() => props.select("")}
            >
              <Icon path="M4 5a1 1 0 011-1h4a1 1 0 011 1v5a1 1 0 01-1 1H5a1 1 0 01-1-1V5zm10 0a1 1 0 011-1h4a1 1 0 011 1v2a1 1 0 01-1 1h-4a1 1 0 01-1-1V5zM4 15a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1H5a1 1 0 01-1-1v-4zm10-3a1 1 0 011-1h4a1 1 0 011 1v7a1 1 0 01-1 1h-4a1 1 0 01-1-1v-7z" />
              <span class="flex-1 text-left font-medium">Overview</span>
              <Show when={running()}>
                <span class="badge badge-info">{running()} running</span>
              </Show>
            </button>
          </li>
        </ul>

        <Show when={syncStore.config.sources.length > FILTER_AFTER}>
          <div class="px-2 py-2">
            <input
              class="input w-full"
              type="search"
              placeholder="Filter sources"
              aria-label="Filter sources"
              value={filter()}
              onInput={(e) => setFilter(e.currentTarget.value)}
            />
          </div>
        </Show>

        <For
          each={groups()}
          fallback={
            <p class="px-4 py-2 text-sm text-base-content/60">
              {filter() ? "No sources match." : "No sources yet."}
            </p>
          }
        >
          {(group) => (
            <ul class="menu w-full gap-1">
              <li class="menu-title flex-row justify-between">
                <span>{group.title}</span>
                <span>{group.sources.length}</span>
              </li>
              <For each={group.sources}>
                {(source) => (
                  <SourceItem
                    source={source}
                    active={props.section === sourceKey(source)}
                    now={props.now}
                    select={props.select}
                  />
                )}
              </For>
            </ul>
          )}
        </For>
      </nav>

      <div class="flex shrink-0 gap-2 border-t border-base-300 p-3">
        <button
          type="button"
          class="btn flex-1"
          classList={{ "btn-active": props.view === "add" }}
          onClick={() => props.select(ADD)}
        >
          <Icon path="M12 4v16m8-8H4" />
          Add source
        </button>
        <button
          type="button"
          class="btn btn-ghost"
          onClick={props.openSettings}
          title="Sync settings"
          aria-label="Sync settings"
        >
          <Icon path={SETTINGS_ICON} />
        </button>
      </div>
    </div>
  );
}

function SourceItem(props: {
  source: SourceConfig;
  active: boolean;
  now: number;
  select: (section: string) => void;
}) {
  const key = () => sourceKey(props.source);
  const job = () => runningJob(key());
  const summary = createMemo(() => {
    let problems = 0;
    let last = 0;
    const pubkeys = sourcePubkeys(props.source);
    for (const pubkey of pubkeys) {
      const status = syncStore.authorResults[pubkey]?.status;
      if (status === "partial" || status === "failed") problems++;
      last = Math.max(last, syncStore.state.lastSynced[pubkey] ?? 0);
    }
    return { members: pubkeys.length, problems, last };
  });

  return (
    <li>
      <button
        type="button"
        class="items-start py-2"
        classList={{ "menu-active": props.active }}
        aria-current={props.active ? "page" : undefined}
        onClick={() => props.select(key())}
      >
        <SourceAvatar source={props.source} />
        <span class="min-w-0 flex-1 text-left">
          <SourceTitle
            source={props.source}
            class="block truncate font-medium"
          />
          <span class="block truncate text-sm opacity-70">
            <Show
              when={job()}
              fallback={
                <>
                  <Show when={props.source.type === "list"}>
                    {formatCount(summary().members, "member")} ·{" "}
                  </Show>
                  <Show
                    when={summary().problems}
                    fallback={
                      summary().last
                        ? formatRelative(summary().last * 1000, props.now)
                        : "Never synced"
                    }
                  >
                    <span class="text-warning">
                      {summary().problems.toLocaleString()}{" "}
                      {summary().problems === 1 ? "problem" : "problems"}
                    </span>
                  </Show>
                </>
              }
            >
              {(running) => (
                <>
                  Syncing
                  {running().authors > 1
                    ? ` ${running().done}/${running().authors}`
                    : "…"}
                </>
              )}
            </Show>
          </span>
        </span>
        <Show when={job()}>
          <Icon path={SYNC_ICON} class="animate-spin text-info" />
        </Show>
      </button>
    </li>
  );
}
