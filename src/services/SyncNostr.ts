import { EventStore } from "applesauce-core";
import { verifyEvent } from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import type {
  AddressPointer,
  AddressPointerWithoutD,
  EventPointer,
} from "applesauce-core/helpers/pointers";
import type { ProfileContent } from "applesauce-core/helpers/profile";
import {
  createEventLoaderForStore,
  type SyncAuthContext,
} from "applesauce-loaders/loaders";
import { RelayPool } from "applesauce-relay";
import {
  BehaviorSubject,
  EMPTY,
  filter,
  firstValueFrom,
  type Observable,
  of,
  timeout,
} from "rxjs";
import type { SyncAppConfig, SyncRunConfig } from "./SyncTypes";

/**
 * The relay pool and event store the sync dashboard resolves profiles, lists
 * and NIP-65 relay lists through. Kept apart from window.nostrdb, which reads
 * the local relay only.
 */
export const syncEventStore = new EventStore();
syncEventStore.verifyEvent = verifyEvent;

export const syncPool = new RelayPool();

const lookupRelays$ = new BehaviorSubject<string[]>([]);
const extraRelays$ = new BehaviorSubject<string[]>([]);
let cacheRelays: string[] = [];
let timeoutMs = 30_000;

// Anything that asks the store for an event it doesn't have batches a request,
// follows relay hints, checks the local relays, then the lookup relays
createEventLoaderForStore(syncEventStore, syncPool, {
  // The local relays are archives, which makes them a good first stop
  cacheRequest: (filters: Filter[]) =>
    cacheRelays.length ? syncPool.request(cacheRelays, filters) : EMPTY,
  lookupRelays: lookupRelays$,
  extraRelays: extraRelays$,
});

/** Points the store's loader at the relays of the current config */
export function configureSyncNostr(config: SyncRunConfig): void {
  lookupRelays$.next(config.lookupRelays);
  extraRelays$.next(config.extraRelays);
  cacheRelays = config.destinations;
  timeoutMs = config.sync.timeoutMs;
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

/** Waits for the first defined value, giving up after the configured timeout */
function resolve<T>(source: Observable<T | undefined>): Promise<T | undefined> {
  return firstValueFrom(
    source.pipe(
      filter((value): value is T => value !== undefined),
      timeout({ first: timeoutMs, with: () => of(undefined) }),
    ),
    { defaultValue: undefined },
  );
}

/** Loads an event by pointer, or undefined when no relay has it */
export function loadSyncEvent(
  pointer: EventPointer | AddressPointer | AddressPointerWithoutD,
): Promise<NostrEvent | undefined> {
  return resolve(syncEventStore.event(pointer));
}

/** Loads a user's kind 0 profile content */
export function loadSyncProfile(
  pubkey: string,
): Promise<ProfileContent | undefined> {
  return resolve(syncEventStore.profile(pubkey));
}
