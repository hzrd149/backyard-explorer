/** Keys the app stores in each namespace group (see Namespaces.ts) */

/** settings: the portable part of the app config (see ConfigService) */
export const SETTINGS_CONFIG_KEY = "config";
export const SETTINGS_RESULT_FILTERS_KEY = "result-filters";
/** settings: whether the timeline map is on (boolean) */
export const SETTINGS_TIMELINE_MAP_KEY = "timeline-map";
/** settings: the timeline map's visible span in seconds */
export const SETTINGS_TIMELINE_SPAN_KEY = "timeline-map-span";

/** history: recent searches, newest first */
export const HISTORY_QUERIES_KEY = "queries";

/**
 * Every key the settings and history groups hold. Only these are read before
 * the app renders (one batched read per group, not a scan), so a new key in
 * either group must be added here.
 */
export const STARTUP_KEYS = {
  settings: [
    SETTINGS_CONFIG_KEY,
    SETTINGS_RESULT_FILTERS_KEY,
    SETTINGS_TIMELINE_MAP_KEY,
    SETTINGS_TIMELINE_SPAN_KEY,
  ],
  history: [HISTORY_QUERIES_KEY],
} as const;

/** sync: the sync sources and options (SyncAppConfig) */
export const SYNC_CONFIG_KEY = "config";
/** sync: summaries of recent sync runs (JobSummary[]) */
export const SYNC_HISTORY_KEY = "history";
/** sync: where older versions kept each list source's members, now on the local relays */
export const SYNC_MEMBERS_PREFIX = "members:";

/** sync-cursors: one { cursor?, lastSynced? } per author pubkey (see SyncState) */
export interface StoredCursor {
  cursor?: number | null;
  lastSynced?: number;
}

/** The legacy localStorage keys, moved into IndexedDB once */
export const LEGACY_KEYS = {
  config: "nostrdb-config",
  syncConfig: "sync-config",
  syncState: "sync-state",
  syncHistory: "sync-history",
  syncResults: "sync-author-results",
  syncMembers: "sync-list-members",
  syncLastRun: "sync-last-run",
  queries: "backyard-explorer:history",
  resultFilters: "backyard-explorer:result-filters",
  timelineMap: "timeline-map",
  timelineSpan: "timeline-map-span",
} as const;

/** Config fields that follow the user to every device; the rest stay in this browser */
export const PORTABLE_CONFIG_FIELDS = [
  "lookupRelays",
  "autoPinMedia",
  "autoTrustMedia",
  "lookupProviders",
  "primal",
  "nip50",
  "relatr",
  "openRanking",
] as const;

/** sync: the last run as stored by versions before run history, kept until history replaces it */
export const SYNC_LEGACY_LAST_RUN_KEY = "legacy-last-run";
