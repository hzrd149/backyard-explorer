import { createSignal, createEffect, onCleanup } from "solid-js";
import { routeToQuery } from "./DeepLinks";

// URL state management utilities
export class URLStateManager {
  private static instance: URLStateManager;
  private listeners: Set<() => void> = new Set();

  private constructor() {
    // Listen for browser navigation events
    window.addEventListener("popstate", this.handlePopState.bind(this));
    // Deep links like #/p/npub1… open as a ?q= search
    window.addEventListener("hashchange", this.applyHashRoute);
    this.applyHashRoute();
  }

  private applyHashRoute = () => {
    const query = routeToQuery(window.location.hash);
    if (query === undefined) return;
    const url = new URL(window.location.href);
    url.hash = "";
    url.searchParams.set("q", query);
    window.history.replaceState({}, "", url.toString());
    this.listeners.forEach((listener) => listener());
  };

  static getInstance(): URLStateManager {
    if (!URLStateManager.instance) {
      URLStateManager.instance = new URLStateManager();
    }
    return URLStateManager.instance;
  }

  private handlePopState = () => {
    // Notify all listeners that URL has changed
    this.listeners.forEach((listener) => listener());
  };

  // Subscribe to URL changes
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Get current search query from URL
  getSearchQuery(): string {
    const urlParams = new URLSearchParams(window.location.search);
    return urlParams.get("q") || "";
  }

  // Set search query in URL
  setSearchQuery(query: string): void {
    const url = new URL(window.location.href);

    if (query.trim()) {
      url.searchParams.set("q", query.trim());
    } else {
      url.searchParams.delete("q");
    }

    // Update URL without triggering a page reload
    window.history.pushState({}, "", url.toString());

    // Notify listeners
    this.listeners.forEach((listener) => listener());
  }

  // Clear search query from URL
  clearSearchQuery(): void {
    this.setSearchQuery("");
  }

  /**
   * The open settings category: undefined when settings are closed, "" when
   * the settings page is open without a category (`?settings`)
   */
  getSettingsSection(): string | undefined {
    return this.getPageSection(SETTINGS_PARAM);
  }

  /** Open settings at a category ("" for none), or close them with undefined */
  setSettingsSection(
    section: string | undefined,
    mode: "push" | "replace" = "push",
  ): void {
    this.setPageSection(SETTINGS_PARAM, section, mode);
  }

  /**
   * The section of a full-page view kept in a query parameter: undefined when
   * the view is closed, "" when it is open without a section (`?settings`)
   */
  getPageSection(param: string): string | undefined {
    const section = new URLSearchParams(window.location.search).get(param);
    return section ?? undefined;
  }

  /**
   * Open a full-page view at a section ("" for none), or close it with
   * undefined. Pushed entries are marked so the back button can return with
   * history.back() and leave the browser history as if the browser's own back
   * was used
   */
  setPageSection(
    param: string,
    section: string | undefined,
    mode: "push" | "replace" = "push",
  ): void {
    const url = new URL(window.location.href);
    if (section === undefined) url.searchParams.delete(param);
    else url.searchParams.set(param, section);
    // `?settings=` reads better as `?settings`
    const href = url
      .toString()
      .replace(new RegExp(`([?&]${param})=(?=&|#|$)`), "$1");

    if (mode === "push")
      window.history.pushState({ [IN_APP_STATE]: true }, "", href);
    else window.history.replaceState(window.history.state, "", href);

    this.listeners.forEach((listener) => listener());
  }

  /** Go back within the app, or replace the entry when there is nowhere to go */
  backTo(section: string | undefined, param = SETTINGS_PARAM): void {
    if (window.history.state?.[IN_APP_STATE]) window.history.back();
    else this.setPageSection(param, section, "replace");
  }
}

const SETTINGS_PARAM = "settings";
const SYNC_PARAM = "sync";
/** History state flag marking an entry pushed by the app on top of another */
const IN_APP_STATE = "backyardInApp";

// Hook for managing search query state with URL synchronization
export function useSearchQuery() {
  const urlManager = URLStateManager.getInstance();
  const [query, setQuery] = createSignal(urlManager.getSearchQuery());

  // Subscribe to URL changes
  createEffect(() => {
    const unsubscribe = urlManager.subscribe(() => {
      setQuery(urlManager.getSearchQuery());
    });

    onCleanup(unsubscribe);
  });

  // Function to update both local state and URL
  const updateQuery = (newQuery: string) => {
    setQuery(newQuery);
    urlManager.setSearchQuery(newQuery);
  };

  // Function to clear both local state and URL
  const clearQuery = () => {
    setQuery("");
    urlManager.clearSearchQuery();
  };

  return {
    query,
    updateQuery,
    clearQuery,
  };
}

// Hook for a full-page view whose section is kept in a query parameter
function usePageRoute(param: string) {
  const urlManager = URLStateManager.getInstance();
  const [section, setSection] = createSignal(urlManager.getPageSection(param));

  createEffect(() => {
    const unsubscribe = urlManager.subscribe(() => {
      setSection(urlManager.getPageSection(param));
    });
    onCleanup(unsubscribe);
  });

  return {
    /** undefined when closed, "" when open without a section */
    section,
    open: (section = "", mode: "push" | "replace" = "push") =>
      urlManager.setPageSection(param, section, mode),
    close: () => urlManager.setPageSection(param, undefined),
    backTo: (section: string | undefined) => urlManager.backTo(section, param),
  };
}

// Hook for the open settings category, synchronized with the URL
export function useSettingsRoute() {
  return usePageRoute(SETTINGS_PARAM);
}

// Hook for the open sync dashboard tab (`?sync=sources`), synchronized with the URL
export function useSyncRoute() {
  return usePageRoute(SYNC_PARAM);
}
