import type { NostrEvent } from "applesauce-core/helpers/event";
import type {
  AddressPointer,
  AddressPointerWithoutD,
  EventPointer,
} from "applesauce-core/helpers/pointers";
import type { Profile } from "applesauce-common/casts";
import type { SyncAuthContext } from "applesauce-loaders/loaders";
import { eventStore, firstLoaded, getUser } from "./Nostr";
import { configureSyncMonitors } from "./SyncMonitors";
import type { SyncAppConfig, SyncRunConfig } from "./SyncTypes";

/**
 * What sync adds to the app's event store and loader (see Nostr.ts): its
 * own wait for missing events, and signing relay AUTH challenges.
 */

let timeoutMs = 30_000;

/** Applies the current sync options */
export function configureSyncNostr(config: SyncRunConfig): void {
  timeoutMs = config.sync.timeoutMs;
  configureSyncMonitors(config.monitorPubkeys);
}

interface WindowSigner {
  signEvent(template: unknown): Promise<NostrEvent>;
}

/**
 * Signs a relay's NIP-42 challenge with the browser's window.nostr signer.
 * Typed against the sync loader's narrower context so it also fits relay
 * publish options.
 */
export async function signRelayAuth({ relay }: SyncAuthContext) {
  const signer = (globalThis as { nostr?: WindowSigner }).nostr;
  if (!signer) throw new Error("No window.nostr signer to authenticate with");
  await relay.authenticate({
    signEvent: (template) => signer.signEvent(template),
  });
}

/**
 * Auth options for relay operations: with relay AUTH enabled, answer
 * challenges with the signer; otherwise fail auth walls promptly
 */
export function relayAuthOptions(config: SyncAppConfig) {
  return config.relayAuth
    ? { waitForAuth: true, onAuthRequired: signRelayAuth }
    : { waitForAuth: false };
}

/** Loads an event by pointer through the app's store, or undefined when no relay has it */
export function loadSyncEvent(
  pointer: EventPointer | AddressPointer | AddressPointerWithoutD,
): Promise<NostrEvent | undefined> {
  return firstLoaded(eventStore.event(pointer), timeoutMs);
}

/** Loads a user's profile through the User cast */
export function loadSyncProfile(pubkey: string): Promise<Profile | undefined> {
  return firstLoaded(getUser(pubkey).profile$, timeoutMs);
}

/**
 * Loads each author's NIP-65 outboxes through the User cast's `outboxes$`.
 * Relay lists the store doesn't have are fetched by its event loader, which
 * batches them and checks the local relays, relay hints and lookup relays in
 * turn. Authors with no relay list by the timeout get none.
 */
export async function loadSyncOutboxes(
  pubkeys: string[],
  signal?: AbortSignal,
): Promise<Map<string, string[]>> {
  const entries = await Promise.all(
    pubkeys.map(
      async (pubkey) =>
        [
          pubkey,
          (await firstLoaded(getUser(pubkey).outboxes$, timeoutMs, signal)) ??
            [],
        ] as const,
    ),
  );
  return new Map(entries);
}
