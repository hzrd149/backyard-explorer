import { syncConfig$ } from "./services/SyncConfig";
import { filter, take } from "rxjs";
import { use$ } from "./services/Reactive";
import {
  createSignal,
  onMount,
  createEffect,
  createMemo,
  onCleanup,
  on,
  Show,
  untrack,
  lazy,
  ErrorBoundary,
  Suspense,
} from "solid-js";
import type { ProfilePointer } from "applesauce-core/helpers";
import SearchBar from "./componnts/SearchBar";
import ResultsDisplay from "./componnts/displays/ResultsDisplay";
import SearchWarning from "./componnts/SearchWarning";
import ProfileLookupResults from "./componnts/ProfileLookupResults";
import SettingsView from "./componnts/settings/SettingsView";
import Lightbox from "./componnts/Lightbox";
import EventDetails from "./componnts/EventDetails";
import { SearchProvider } from "./context/SearchContext";
import {
  searchSupported$,
  requiresSearch,
  requiresProfileLookup,
  searchFeed,
  searchProfiles,
} from "./services/SearchService";
import {
  useSearchQuery,
  useSettingsRoute,
  useSyncRoute,
} from "./services/URLState";
import { stripViewTokens } from "./services/DisplayService";
import type { TimelineFeed } from "./services/TimelineFeed";

// The sync dashboard brings its own relay pool, so it loads on first use
const SyncDashboard = lazy(() => import("./componnts/sync/SyncDashboard"));

function SyncLoadScreen(props: { back: () => void; failed?: boolean }) {
  return (
    <div
      class="fixed inset-0 z-[60] flex flex-col bg-base-200"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sync-loading-title"
    >
      <header class="flex h-16 shrink-0 items-center gap-2 border-b border-base-300 bg-base-100 px-2 sm:px-4">
        <button type="button" class="btn btn-ghost" onClick={props.back}>
          Back
        </button>
        <h1 id="sync-loading-title" class="text-lg font-semibold">
          Sync
        </h1>
      </header>
      <div class="mx-auto w-full max-w-6xl space-y-3 p-4 sm:p-6 lg:p-8">
        <Show when={props.failed} fallback={<p role="status">Loading Sync…</p>}>
          <p role="alert">Sync couldn’t load.</p>
          <button
            type="button"
            class="btn"
            onClick={() => window.location.reload()}
          >
            Reload page
          </button>
        </Show>
      </div>
    </div>
  );
}

/** Warm selected relay monitors and start automatic sync if configured. */
function startSyncServices() {
  const subscription = syncConfig$
    .pipe(
      filter(
        (config) =>
          !!config.autoSyncMinutes || config.monitorPubkeys.length > 0,
      ),
      take(1),
    )
    .subscribe(() => {
      void import("./services/SyncController").catch((error) =>
        console.error("Failed to start sync services", error),
      );
    });
  onCleanup(() => subscription.unsubscribe());
}

function App() {
  const [feed, setFeed] = createSignal<TimelineFeed | null>(null);
  const [profiles, setProfiles] = createSignal<ProfilePointer[]>([]);
  const [isLoading, setIsLoading] = createSignal(false);
  const searchSupported = use$(() => searchSupported$);
  const [error, setError] = createSignal<string | null>(null);

  // Use URL state as source of truth for search query
  const { query, updateQuery } = useSearchQuery();
  const settings = useSettingsRoute();
  const settingsOpen = () => settings.section() !== undefined;
  const sync = useSyncRoute();
  const syncOpen = () => sync.section() !== undefined;
  const closeSync = () => sync.backTo(undefined);
  /** A full-page view covers the search page */
  const coverOpen = () => settingsOpen() || syncOpen();

  onMount(startSyncServices);

  // The query without `view:` tokens — switching display modes must not re-fetch
  const fetchQuery = createMemo(() => stripViewTokens(query()));

  // Stop the previous feed's loading whenever it is replaced. Read untracked so
  // that callers inside effects don't re-run whenever the feed changes
  const replaceFeed = (next: TimelineFeed | null) => {
    untrack(feed)?.close();
    setFeed(next);
  };
  onCleanup(() => untrack(feed)?.close());

  // Each search gets an id so a slow earlier search can't overwrite a newer one
  let searchId = 0;

  // Automatically search when the URL query changes. `on` limits tracking to
  // fetchQuery: performSearch reads and replaces the feed, and tracking that
  // would start a new search every time a search finished
  createEffect(
    on(fetchQuery, (currentQuery) => {
      if (currentQuery.trim()) {
        performSearch(currentQuery);
      } else {
        searchId++;
        replaceFeed(null);
        setProfiles([]);
        setError(null);
        setIsLoading(false);
      }
    }),
  );

  const performSearch = async (searchQuery: string) => {
    const id = ++searchId;
    setIsLoading(true);
    setError(null);
    replaceFeed(null);
    setProfiles([]);

    try {
      // Check if this is a profile lookup query
      if (requiresProfileLookup(searchQuery)) {
        console.log("Performing profile lookup for:", searchQuery);
        const profileResults = await searchProfiles(searchQuery);
        if (id === searchId) setProfiles(profileResults);
        return;
      }

      // Regular event search: the feed loads pages as the results are scrolled
      const next = await searchFeed(searchQuery);
      if (id === searchId) replaceFeed(next);
      else next.close();
    } catch (err) {
      if (id === searchId)
        setError(err instanceof Error ? err.message : "Search failed");
    } finally {
      if (id === searchId) setIsLoading(false);
    }
  };

  // Handle search from SearchBar - updates URL which triggers the effect above
  const handleSearch = (searchQuery: string) => {
    updateQuery(searchQuery);
  };

  const hasQuery = () => query().trim().length > 0;
  const shouldShowWarning = () => {
    const currentQuery = query();
    return searchSupported() === false && requiresSearch(currentQuery);
  };

  const noResults = () => (
    <div class="text-center text-base-content/50 mt-8">
      <p>
        No results found. Try searching for events, filter by kind with{" "}
        <code class="bg-base-300 px-2 py-1 rounded">kind:1</code> for notes,{" "}
        <code class="bg-base-300 px-2 py-1 rounded">kind:20</code> for picture
        posts, search by author with{" "}
        <code class="bg-base-300 px-2 py-1 rounded">by:username</code>, filter
        by date with{" "}
        <code class="bg-base-300 px-2 py-1 rounded">since:yesterday</code> or{" "}
        <code class="bg-base-300 px-2 py-1 rounded">after:2024-01-01</code>, or
        lookup profiles with{" "}
        <code class="bg-base-300 px-2 py-1 rounded">p:username</code>.
      </p>
    </div>
  );

  return (
    <SearchProvider updateSearch={handleSearch}>
      {/* Settings cover the search page, which keeps its results and scroll */}
      <Show when={settingsOpen()}>
        <SettingsView
          section={settings.section() ?? ""}
          open={settings.open}
          backTo={settings.backTo}
        />
      </Show>
      <Show when={syncOpen() && !settingsOpen()}>
        <ErrorBoundary
          fallback={(error) => {
            console.error("Failed to open Sync", error);
            return <SyncLoadScreen back={closeSync} failed />;
          }}
        >
          <Suspense fallback={<SyncLoadScreen back={closeSync} />}>
            <SyncDashboard
              section={sync.section() ?? ""}
              open={sync.open}
              backTo={sync.backTo}
              openSettings={() => settings.open("sync")}
            />
          </Suspense>
        </ErrorBoundary>
      </Show>

      <div
        class="min-h-screen bg-base-200"
        inert={coverOpen()}
        aria-hidden={coverOpen() ? "true" : undefined}
      >
        {/* Sync and Settings buttons: a bar above the page on narrow screens,
            where they would cover the title and search bar, and pinned to the
            corner on wide ones */}
        <div class="flex justify-end gap-1 px-2 pt-2 lg:fixed lg:top-4 lg:right-4 lg:z-50 lg:p-0">
          <button
            class="btn btn-circle btn-ghost"
            onClick={() => sync.open()}
            title="Sync"
            aria-label="Sync"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              class="h-6 w-6"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
              />
            </svg>
          </button>
          <button
            class="btn btn-circle btn-ghost"
            onClick={() => settings.open()}
            title="Settings"
            aria-label="Settings"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              class="h-6 w-6"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
              />
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
              />
            </svg>
          </button>
        </div>

        <div class="container mx-auto px-4 pt-2 pb-8 lg:pt-8">
          {!hasQuery() ? (
            // Show only search bar when no query
            <div class="flex flex-col items-center justify-center min-h-[60vh]">
              <div class="text-center mb-8">
                <h1 class="text-3xl sm:text-4xl font-bold text-base-content mb-4">
                  Backyard Explorer
                </h1>
                <p class="text-base-content/70">
                  Search all events in your local Nostr database. Filter by
                  kind:{" "}
                  <code class="bg-base-300 px-2 py-1 rounded">kind:1</code>,{" "}
                  <code class="bg-base-300 px-2 py-1 rounded">k:20</code>{" "}
                  (picture posts), by author:{" "}
                  <code class="bg-base-300 px-2 py-1 rounded">by:username</code>
                  , by date:{" "}
                  <code class="bg-base-300 px-2 py-1 rounded">
                    since:yesterday
                  </code>
                  ,{" "}
                  <code class="bg-base-300 px-2 py-1 rounded">
                    until:"last week"
                  </code>
                  , lookup profiles:{" "}
                  <code class="bg-base-300 px-2 py-1 rounded">p:username</code>,
                  or change how results are shown:{" "}
                  <code class="bg-base-300 px-2 py-1 rounded">view:images</code>
                </p>
              </div>

              {shouldShowWarning() && (
                <div class="mb-6">
                  <SearchWarning />
                </div>
              )}

              <div class="w-full max-w-2xl">
                <SearchBar onSearch={handleSearch} value={query()} />
              </div>

              <div class="mt-8 w-full max-w-3xl mx-auto bg-base-100 rounded-lg p-4 sm:p-6 shadow-sm [overflow-wrap:anywhere]">
                <p class="text-base-content/80 mb-4">
                  This is an example search app built with{" "}
                  <a
                    href="https://hzrd149.github.io/applesauce/"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="text-primary hover:underline font-semibold"
                  >
                    Applesauce
                  </a>{" "}
                  using the{" "}
                  <code class="bg-base-300 px-2 py-1 rounded text-sm">
                    window.nostrdb
                  </code>{" "}
                  API. The source code is available on{" "}
                  <a
                    href="https://github.com/hzrd149/backyard-explorer"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="text-primary hover:underline font-semibold"
                  >
                    GitHub
                  </a>
                  . The app's magic is powered by:
                </p>
                <ul class="space-y-2 text-sm text-base-content/70">
                  <li class="flex items-start">
                    <span class="text-primary mr-2">•</span>
                    <span>
                      <strong>Polyfill</strong> to ensure{" "}
                      <code class="bg-base-300 px-1 py-0.5 rounded text-xs">
                        window.nostrdb
                      </code>{" "}
                      always exists and uses the nostr relay tray{" "}
                      <a
                        href="https://github.com/hzrd149/window.nostrdb.js"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-primary hover:underline"
                      >
                        github.com/hzrd149/window.nostrdb.js
                      </a>
                    </span>
                  </li>
                  <li class="flex items-start">
                    <span class="text-primary mr-2">•</span>
                    <span>
                      <strong>Nostr relay tray</strong>{" "}
                      <a
                        href="https://github.com/CodyTseng/nostr-relay-tray"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-primary hover:underline"
                      >
                        github.com/CodyTseng/nostr-relay-tray
                      </a>{" "}
                      for a local relay that supports search
                    </span>
                  </li>
                  <li class="flex items-start">
                    <span class="text-primary mr-2">•</span>
                    <span>
                      <strong>Applesauce extra</strong>{" "}
                      <a
                        href="https://github.com/hzrd149/applesauce/tree/master/packages/extra"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-primary hover:underline"
                      >
                        github.com/hzrd149/applesauce/tree/master/packages/extra
                      </a>{" "}
                      for event parsing helpers and user search
                    </span>
                  </li>
                  <li class="flex items-start">
                    <span class="text-primary mr-2">•</span>
                    <span>
                      <strong>User search</strong> powered by{" "}
                      <a
                        href="https://primal.net"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-primary hover:underline"
                      >
                        Primal
                      </a>
                      ,{" "}
                      <a
                        href="https://github.com/Open-Ranking/protocol"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-primary hover:underline"
                      >
                        Open Ranking
                      </a>
                      , and{" "}
                      <a
                        href="https://contextvm.org"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-primary hover:underline"
                      >
                        Relatr (ContextVM)
                      </a>
                    </span>
                  </li>
                  <li class="flex items-start">
                    <span class="text-primary mr-2">•</span>
                    <span>
                      <strong>Browser extension</strong> for injecting the{" "}
                      <code class="bg-base-300 px-1 py-0.5 rounded text-xs">
                        window.nostrdb
                      </code>{" "}
                      API{" "}
                      <a
                        href="https://github.com/hzrd149/nostr-bucket"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-primary hover:underline"
                      >
                        github.com/hzrd149/nostr-bucket
                      </a>
                    </span>
                  </li>
                </ul>
              </div>
            </div>
          ) : (
            // Show search results when there's a query
            <>
              {shouldShowWarning() && (
                <div class="mb-6">
                  <SearchWarning />
                </div>
              )}

              <div class="mb-8">
                <SearchBar onSearch={handleSearch} value={query()} />
              </div>

              {isLoading() && (
                <div class="flex justify-center mb-6">
                  <span class="loading loading-spinner loading-lg"></span>
                </div>
              )}

              {error() && (
                <div class="alert alert-error mb-6">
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
                  <span>{error()}</span>
                </div>
              )}

              {/* Show profile lookup results if we have any */}
              {profiles().length > 0 && (
                <div class="mb-8">
                  <ProfileLookupResults
                    profiles={profiles()}
                    isLoading={isLoading()}
                    error={error()}
                  />
                </div>
              )}

              {/* Event results, loaded page by page as they are scrolled */}
              <Show when={feed()} keyed>
                {(current) => (
                  <ResultsDisplay
                    feed={current}
                    query={query()}
                    empty={noResults()}
                  />
                )}
              </Show>

              {/* Show no results message if a lookup found nothing */}
              {profiles().length === 0 &&
                !feed() &&
                !isLoading() &&
                !error() &&
                searchSupported() !== undefined &&
                noResults()}
            </>
          )}
        </div>
      </div>
      <Lightbox />
      <EventDetails />
    </SearchProvider>
  );
}

export default App;
