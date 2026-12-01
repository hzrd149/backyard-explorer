/**
 * Types for the sync dashboard, which mirrors events authored by tracked
 * pubkeys into the local relay. Ported from the `nostr-sync` CLI; its
 * `nostr-sync.json` and `nostr-sync.state.json` files parse into these.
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
  /** Author batches synced at once */
  authorConcurrency: number;
  /** Source relays synced at once within a batch */
  relayConcurrency: number;
  /** Destination publications in flight per batch */
  publishConcurrency: number;
  /** Relay progress and publication timeout */
  timeoutMs: number;
  /** Fallback pagination block size */
  pageSize: number;
  /** The most authors requested together in one filter */
  batchSize: number;
  /** Caps the outbox relays per batch via optimal relay selection; null uses every outbox */
  maxConnections: number | null;
  /** Caps the outbox relays used per author; null uses every outbox */
  maxRelaysPerUser: number | null;
}

export interface SyncAppConfig {
  version: 1;
  /** Relay that receives synchronized events */
  destination: string;
  /** Relays used to discover kind-10002 NIP-65 relay lists, profiles and lists */
  lookupRelays: string[];
  /** Source relays always queried in addition to discovered outboxes */
  extraRelays: string[];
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

export interface SyncState {
  version: 1;
  /** Inclusive resume timestamp per canonical lowercase hex pubkey */
  cursors: Record<string, number | null>;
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
