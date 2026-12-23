import { castEvent } from "applesauce-core";
import { RelayMonitor } from "applesauce-common/casts";
import {
  isValidRelayMonitorAnnouncement,
  RELAY_MONITOR_ANNOUNCEMENT_KIND,
} from "applesauce-common/helpers";
import { RemoteMonitorRelayLiveness } from "applesauce-extra/remote-monitor-relay-liveness";
import {
  catchError,
  endWith,
  ignoreElements,
  map,
  of,
  startWith,
  tap,
  timeout,
} from "rxjs";
import { eventStore, pool, remoteLiveness$ } from "./Nostr";

const monitorRelays = [
  "wss://relay.nostr.watch/",
  "wss://monitorlizard.nostr1.com/",
];
const announcements = { kinds: [RELAY_MONITOR_ANNOUNCEMENT_KIND], limit: 100 };

export const syncMonitors$ = eventStore
  .timeline(announcements)
  .pipe(
    map((events) =>
      events
        .filter(isValidRelayMonitorAnnouncement)
        .map((event) => castEvent(event, RelayMonitor, eventStore)),
    ),
  );

/** Load the picker directory once; previously seen monitors remain available. */
export function discoverSyncMonitors() {
  return pool.request(monitorRelays, announcements).pipe(
    timeout({ each: 10_000 }),
    tap((event) => eventStore.add(event)),
    ignoreElements(),
    endWith("ready" as const),
    catchError(() => of("unavailable" as const)),
    startWith("loading" as const),
  );
}

let selected: string[] = [];

export function configureSyncMonitors(pubkeys: string[]) {
  if (
    pubkeys.length === selected.length &&
    pubkeys.every((key, i) => key === selected[i])
  )
    return;
  remoteLiveness$.value?.destroy();
  remoteLiveness$.next(undefined);
  selected = [...pubkeys];
  if (!selected.length) return;
  const health = new RemoteMonitorRelayLiveness(eventStore, {
    monitors: selected.map((pubkey) => ({ pubkey, relays: monitorRelays })),
    // An expired report counts only if the same monitor still reports on other relays.
    staleAsOffline: true,
    maxAge: 24 * 3600_000,
    limit: 5000,
  });
  remoteLiveness$.next(health);
  health.connectToPool(pool);
}

export function isOfflineSyncRelay(url: string): boolean {
  return pool.filterRelays([url]).length === 0;
}
