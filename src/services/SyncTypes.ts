/**
 * Types for the sync dashboard, which mirrors events authored by tracked
 * pubkeys into the local relays. Ported from the `nostr-sync` CLI.
 */

/** A single tracked public key */
export interface PubkeySource {
  type: "pubkey";
  pubkey: string;
  label?: string;
}

/**
 * A NIP-19 pointer (naddr, nevent, or note) to an event whose "p" tags name
 * the pubkeys to sync. The pointer is stored canonically re-encoded.
 */
export interface ListSource {
  type: "list";
  pointer: string;
  label?: string;
}

/** A configured source of pubkeys to sync */
export type SourceConfig = PubkeySource | ListSource;

/** A pubkey to sync, after sources have been expanded */
export interface SyncTarget {
  pubkey: string;
  label?: string;
}

export interface SyncTuning {
  /** Source relays loaded at once for an author */
  relayConcurrency: number;
  /** Local relay publications in flight at once */
  publishConcurrency: number;
  /** Relay progress and publication timeout */
  timeoutMs: number;
  /** Fallback pagination block size */
  pageSize: number;
  /** Caps the outbox relays used per author; null uses every outbox */
  maxRelaysPerUser: number | null;
}

/** Sync options as stored. Synced events always go to the app's local relays */
export interface SyncAppConfig {
  version: 1;
  /** Additional source relays, subject to the same monitor exclusions as outboxes */
  extraRelays: string[];
  /** NIP-66 monitor pubkeys trusted for remote source selection */
  monitorPubkeys: string[];
  kinds: {
    /** Kind allowlist; null requests every authored kind */
    include: number[] | null;
    /** Kinds fetched but not forwarded */
    exclude: number[];
  };
  sync: SyncTuning;
  sources: SourceConfig[];
  /** Repeat a full sync this often while the dashboard is open; null is manual only */
  autoSyncMinutes: number | null;
  /** Answer NIP-42 AUTH challenges with the window.nostr signer */
  relayAuth: boolean;
}

/** The options a sync runs with, plus the local relays it copies events to */
export interface SyncRunConfig extends SyncAppConfig {
  destinations: string[];
}

export interface SyncState {
  version: 1;
  /** Inclusive resume timestamp per canonical lowercase hex pubkey */
  cursors: Record<string, number | null>;
  /** When each tracked author last finished syncing, in Unix seconds, so the least recent go first */
  lastSynced: Record<string, number>;
}

export type AuthorSyncStatus = "success" | "partial" | "failed" | "skipped";

export interface AuthorSyncResult {
  pubkey: string;
  label?: string;
  status: AuthorSyncStatus;
  imported: number;
  cursor: number | null;
  errors: string[];
}
