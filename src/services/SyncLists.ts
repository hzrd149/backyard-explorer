import { isAddressableKind, relaySet } from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import { catchError, EMPTY, lastValueFrom, merge, toArray } from "rxjs";
import { DEFAULT_LOOKUP_RELAYS, getConfig } from "./ConfigService";
import { pool } from "./Nostr";
import { isOfflineSyncRelay } from "./SyncMonitors";
import { loadSyncOutboxes, relayAuthOptions } from "./SyncNostr";
import {
  isAddressPointer,
  type ListPointer,
  parseListPointer,
  pointerKey,
} from "./SyncPointers";
import type { ListSource, SyncAppConfig, SyncRunConfig } from "./SyncTypes";

/**
 * List sources live on the local relays: each run loads the newest copy of a
 * list from the network and stores it there, and the members shown between
 * runs are read back from the local relays rather than kept elsewhere.
 */

/** The filter that matches the event a list pointer names */
export function listFilter(pointer: ListPointer): Filter {
  if (!isAddressPointer(pointer)) return { ids: [pointer.id] };
  return {
    kinds: [pointer.kind],
    authors: [pointer.pubkey],
    // A replaceable kind that isn't addressable, like kind 3, has no "d" tag
    ...(isAddressableKind(pointer.kind) && { "#d": [pointer.identifier] }),
  };
}

/** The newest of the events that match a pointer */
export function newestList(
  pointer: ListPointer,
  events: Iterable<NostrEvent>,
): NostrEvent | undefined {
  const filter = listFilter(pointer);
  let newest: NostrEvent | undefined;
  for (const event of events) {
    if (filter.ids && !filter.ids.includes(event.id)) continue;
    if (filter.kinds && !filter.kinds.includes(event.kind)) continue;
    if (filter.authors && !filter.authors.includes(event.pubkey)) continue;
    if (
      filter["#d"] &&
      !event.tags.some((t) => t[0] === "d" && t[1] === filter["#d"]![0])
    )
      continue;
    if (!newest || event.created_at > newest.created_at) newest = event;
  }
  return newest;
}

/** Every event the relays return for the filters; relays that fail add none */
async function requestAll(
  relays: string[],
  filters: Filter[],
  config: SyncAppConfig,
): Promise<NostrEvent[]> {
  if (!relays.length || !filters.length) return [];
  return lastValueFrom(
    merge(
      ...relays.map((relay) =>
        pool
          .relay(relay)
          .request(filters, {
            timeout: config.sync.timeoutMs,
            reconnect: false,
            ...relayAuthOptions(config),
          })
          .pipe(catchError(() => EMPTY)),
      ),
    ).pipe(toArray()),
    { defaultValue: [] },
  );
}

/** The list pointers of some sources, by {@link pointerKey} */
function pointersOf(sources: ListSource[]): Map<string, ListPointer> {
  const pointers = new Map<string, ListPointer>();
  for (const source of sources) {
    const pointer = parseListPointer(source.pointer);
    if (pointer) pointers.set(pointerKey(pointer), pointer);
  }
  return pointers;
}

/** The newest copy of each list the local relays hold, by {@link pointerKey} */
export async function loadLocalLists(
  config: SyncRunConfig,
  sources: ListSource[],
): Promise<Map<string, NostrEvent>> {
  const pointers = pointersOf(sources);
  const events = await requestAll(
    config.destinations,
    [...pointers.values()].map(listFilter),
    config,
  );
  const found = new Map<string, NostrEvent>();
  for (const [key, pointer] of pointers) {
    const event = newestList(pointer, events);
    if (event) found.set(key, event);
  }
  return found;
}

/**
 * The relays a list may be on: its relay hints, its author's outboxes, the
 * extra source relays and the lookup relays, without relays known offline
 */
async function listRelays(
  pointer: ListPointer,
  config: SyncRunConfig,
): Promise<string[]> {
  const author = isAddressPointer(pointer) ? pointer.pubkey : pointer.author;
  const outboxes = author
    ? ((await loadSyncOutboxes([author])).get(author) ?? [])
    : [];
  const local = new Set(relaySet(config.destinations));
  return relaySet(
    pointer.relays ?? [],
    outboxes,
    config.extraRelays,
    getConfig().lookupRelays ?? DEFAULT_LOOKUP_RELAYS,
  ).filter((url) => !local.has(url) && !isOfflineSyncRelay(url));
}

/** Stores an event on the local relays; returns why any refused it */
async function storeLocally(
  config: SyncRunConfig,
  event: NostrEvent,
): Promise<string[]> {
  const failures: string[] = [];
  await Promise.all(
    config.destinations.map(async (relay) => {
      try {
        const response = await pool.relay(relay).publish(event, {
          timeout: config.sync.timeoutMs,
          ...relayAuthOptions(config),
        });
        if (!response.ok)
          throw new Error(response.message || "relay rejected event");
      } catch (error) {
        failures.push(
          `${relay}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),
  );
  return failures;
}

export interface ResolvedList {
  /** The newest copy found, on the network or the local relays */
  event?: NostrEvent;
  /** Where it came from: the network, or only the local relays */
  from?: "network" | "local";
  /** Why the network copy couldn't be loaded or stored */
  error?: string;
}

/**
 * Loads a list's newest copy for a run. The network is always asked, so
 * changes to the list are picked up; the newest copy is then stored on the
 * local relays. When the network has none, the local copy is used.
 */
export async function resolveList(
  config: SyncRunConfig,
  pointer: ListPointer,
  local: NostrEvent | undefined,
): Promise<ResolvedList> {
  let remote: NostrEvent | undefined;
  try {
    remote = newestList(
      pointer,
      await requestAll(
        await listRelays(pointer, config),
        [listFilter(pointer)],
        config,
      ),
    );
  } catch {
    remote = undefined;
  }
  if (!remote && !local)
    return { error: "event not found on the local or any configured relay" };
  const fromLocal =
    !remote || (!!local && local.created_at >= remote.created_at);
  const event = fromLocal ? local! : remote!;
  // One local relay already has the local copy; with more, it may be missing
  // from some, and publishing again is harmless
  const failures =
    fromLocal && config.destinations.length <= 1
      ? []
      : await storeLocally(config, event);
  return {
    event,
    from: fromLocal ? "local" : "network",
    ...(failures.length && {
      error: `couldn't store it on the local relays (${failures.join("; ")})`,
    }),
  };
}
