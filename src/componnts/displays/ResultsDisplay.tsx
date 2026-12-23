import {
  createEffect,
  createMemo,
  createSignal,
  from,
  onCleanup,
  Show,
  type JSX,
} from "solid-js";
import { Dynamic } from "solid-js/web";
import { tryPlanQuery } from "../../services/QueryPlanner";
import {
  getDisplayModeInfo,
  resolveDisplayMode,
} from "../../services/DisplayService";
import type { FeedState, TimelineFeed } from "../../services/TimelineFeed";
import DisplaySwitcher from "./DisplaySwitcher";
import FeedSentinel from "./FeedSentinel";
import ResultFilterBar from "./ResultFilterBar";
import {
  applyResultFilters,
  kindFacets,
  loadFilterSettings,
  saveFilterSettings,
  type ResultFilterSettings,
} from "../../services/ResultFilters";
import { DISPLAY_COMPONENTS, NARROW_MODES } from "./index";
import TimelineMinimap from "./TimelineMinimap";
import {
  canMapTimeline,
  createTimelineMap,
  loadTimelineMapEnabled,
  saveTimelineMapEnabled,
  type TimelineMapState,
} from "../../services/TimelineMap";
import { formatDateTime } from "./format";
import { storageMap } from "../../services/storage/StorageManager";

interface ResultsDisplayProps {
  /** The feed for one search, it loads more events as the results are scrolled */
  feed: TimelineFeed;
  query: string;
  /** Shown when the feed finished without finding anything */
  empty: JSX.Element;
}

/** Events loaded per request in views whose page doesn't grow with their results */
const BOUNDED_BATCH = 500;

const INITIAL_STATE: FeedState = {
  loading: true,
  complete: false,
  range: { since: 0, until: 0 },
};

/**
 * Renders search results using the display mode chosen with `view:` or
 * inferred from the query. Display modes never change what is fetched, and
 * switching between them keeps the loaded results.
 */
export default function ResultsDisplay(props: ResultsDisplayProps) {
  // The feed is fixed for the lifetime of this component, App re-creates it per search
  const events = from(props.feed.events$, []);
  const state = from(props.feed.state$, INITIAL_STATE);
  const anchor = props.feed.anchor$
    ? from(props.feed.anchor$)
    : () => undefined;

  // A map of the whole result set when the local relay speaks NIP-77. It only
  // talks to the relay while it is turned on
  const mappable = canMapTimeline(props.feed.filters);
  const map = createTimelineMap(props.feed.filters ?? []);
  const [mapOn, setMapOn] = createSignal(loadTimelineMapEnabled());
  const [mapState, setMapState] = createSignal<TimelineMapState | null>(null);
  createEffect(() => {
    if (!mappable || !mapOn()) return setMapState(null);
    const sub = map.state$.subscribe(setMapState);
    onCleanup(() => sub.unsubscribe());
  });
  const toggleMap = (on: boolean) => {
    setMapOn(on);
    saveTimelineMapEnabled(on);
  };

  let top: HTMLDivElement | undefined;
  // After a jump the new results start at the top of the list
  const scrollToTop = () => {
    if (top && top.getBoundingClientRect().top < 0)
      top.scrollIntoView({ block: "start" });
  };

  const plan = createMemo(
    () => tryPlanQuery(props.query) ?? { kinds: [], mimeTypes: [] },
  );
  const resolved = createMemo(() => resolveDisplayMode(plan()));

  // Client-side filters over the loaded results; they never change what is fetched
  const [settings, setSettings] = createSignal(loadFilterSettings());
  const [text, setText] = createSignal("");
  // Changed on another device, found after the app started
  onCleanup(
    storageMap("settings").onRefresh(() => {
      setMapOn(loadTimelineMapEnabled());
      setSettings(loadFilterSettings());
    }),
  );
  const updateSettings = (next: ResultFilterSettings) => {
    setSettings(next);
    saveFilterSettings(next);
  };
  const filtered = createMemo(() =>
    applyResultFilters(events(), settings(), text()),
  );
  const facets = createMemo(() => kindFacets(events()));
  const narrow = () => NARROW_MODES.includes(resolved().mode);
  const bounded = () => getDisplayModeInfo(resolved().mode).bounded;
  const empty = () => events().length === 0 && state().complete;

  return (
    <div
      ref={top}
      class="mx-auto scroll-mt-4"
      classList={{ "max-w-4xl": narrow(), "pr-8 sm:pr-12": !!mapState() }}
    >
      <Show when={mapState()}>
        {(data) => (
          <TimelineMinimap
            feed={props.feed}
            map={map}
            data={data()}
            state={state()}
            anchor={anchor()}
            count={events().length}
            onJump={scrollToTop}
            onClose={() => toggleMap(false)}
          />
        )}
      </Show>
      <div class="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 class="text-2xl font-bold">
          {filtered().visible.length}
          <Show when={!state().complete && filtered().hidden === 0}>
            +
          </Show>{" "}
          result
          {filtered().visible.length !== 1 ? "s" : ""}
          <Show when={filtered().hidden > 0}>
            <span class="text-base font-normal text-base-content/50">
              {" "}
              of {events().length}
              <Show when={!state().complete}>+</Show> loaded
            </span>
          </Show>
        </h2>
        <div class="flex items-center gap-2">
          <Show when={mappable}>
            <button
              class="btn"
              classList={{ "btn-active": mapOn() }}
              aria-pressed={mapOn()}
              title="Show when every result happened, on a scrubbable map. Needs NIP-77 on the local relay"
              onClick={() => toggleMap(!mapOn())}
            >
              Timeline map
            </button>
          </Show>
          <DisplaySwitcher query={props.query} resolved={resolved()} />
        </div>
      </div>
      <Show when={anchor() !== undefined}>
        <div class="mb-4 flex flex-wrap items-center gap-3">
          <span class="text-base-content/70">
            {props.feed.ascending ? "Starting from" : "Showing from"}{" "}
            {formatDateTime(anchor()!)}
          </span>
          <button
            class="btn"
            onClick={() => {
              props.feed.jumpTo?.(undefined);
              scrollToTop();
            }}
          >
            {props.feed.ascending ? "Back to oldest" : "Back to newest"}
          </button>
        </div>
      </Show>
      <Show when={events().length > 0}>
        <ResultFilterBar
          settings={settings()}
          onChange={updateSettings}
          text={text()}
          onText={setText}
          result={filtered()}
          facets={facets()}
          queryKinds={plan().kinds}
        />
      </Show>
      <Show when={!empty()} fallback={props.empty}>
        <Dynamic
          component={DISPLAY_COMPONENTS[resolved().mode]}
          events={filtered().visible}
          complete={state().complete}
        />
      </Show>
      <FeedSentinel
        feed={props.feed}
        state={state()}
        count={events().length}
        batch={bounded() ? BOUNDED_BATCH : undefined}
      />
    </div>
  );
}
