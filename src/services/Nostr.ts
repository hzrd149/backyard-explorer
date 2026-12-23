import { lookupRelays$ } from "./ConfigService";
import { castUser, type User } from "applesauce-common/casts";
import { EventStore } from "applesauce-core";
import { verifyEvent } from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import type {
  AddressPointer,
  AddressPointerWithoutD,
  EventPointer,
  ProfilePointer,
} from "applesauce-core/helpers/pointers";
import { createEventLoaderForStore } from "applesauce-loaders/loaders";
import type { RemoteMonitorRelayLiveness } from "applesauce-extra/remote-monitor-relay-liveness";
import { RelayLiveness, RelayPool } from "applesauce-relay";
import {
  BehaviorSubject,
  switchMap,
  filter,
  firstValueFrom,
  fromEvent,
  NEVER,
  type Observable,
  of,
  takeUntil,
  timeout,
} from "rxjs";

/**
 * The app's one event store. Everything that loads a known event or reads
 * about a user goes through it, usually via a cast:
 *
 *   cast (castUser(...).profile$) → event store → local relays
 *   (window.nostrdb) → relay hints → lookup relays
 *
 * Events the store doesn't have are requested by its event loader, which
 * batches requests, asks the local relays first, and only then goes out to
 * relays. Searches over the local database don't use the store; they query
 * window.nostrdb directly so their results stay local.
 */
export const eventStore = new EventStore();
eventStore.verifyEvent = verifyEvent;

export const localLiveness = new RelayLiveness();
// Keep existing pool subscriptions reactive when the trusted keys change.
export const remoteLiveness$ = new BehaviorSubject<
  RemoteMonitorRelayLiveness | undefined
>(undefined);
/** The relay pool for everything that leaves the local relays */
export const pool = new RelayPool({
  liveness: [
    localLiveness,
    {
      unhealthy$: remoteLiveness$.pipe(
        switchMap((source) => source?.unhealthy$ ?? of([])),
      ),
      filter: (urls) => remoteLiveness$.value?.filter(urls) ?? urls,
    },
  ],
});

/** Reads from the local relays through window.nostrdb, once it has loaded */
function localRequest(filters: Filter[]) {
  return typeof window !== "undefined" && window.nostrdb
    ? window.nostrdb.query(filters)
    : [];
}

createEventLoaderForStore(eventStore, pool, {
  cacheRequest: localRequest,
  lookupRelays: lookupRelays$,
});

/** How long one-off loads wait before deciding an event can't be found */
export const LOAD_TIMEOUT = 10_000;

/** The {@link User} cast for a pubkey or profile pointer, backed by the app's store */
export function getUser(user: string | ProfilePointer): User {
  return castUser(user, eventStore);
}

/**
 * Waits for the first defined value of a store observable, or undefined when
 * nothing arrives in time or the signal aborts
 */
export function firstLoaded<T>(
  source: Observable<T | undefined>,
  timeoutMs = LOAD_TIMEOUT,
  signal?: AbortSignal,
): Promise<T | undefined> {
  return firstValueFrom(
    source.pipe(
      filter((value): value is T => value !== undefined && value !== null),
      timeout({ first: timeoutMs, with: () => of(undefined) }),
      takeUntil(signal ? fromEvent(signal, "abort") : NEVER),
    ),
    { defaultValue: undefined },
  );
}

/** Loads an event by pointer through the store, or undefined when no one has it */
export function loadEvent(
  pointer: EventPointer | AddressPointer | AddressPointerWithoutD,
  timeoutMs?: number,
): Promise<NostrEvent | undefined> {
  return firstLoaded(eventStore.event(pointer), timeoutMs);
}
