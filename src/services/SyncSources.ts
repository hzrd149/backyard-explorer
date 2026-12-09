import { isAddressableKind } from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { loadLocalLists, resolveList } from "./SyncLists";
import { loadSyncEvent, loadSyncProfile } from "./SyncNostr";
import {
  composeListLabel,
  FOLLOWS_TITLE,
  isAddressPointer,
  type ListPointer,
  listPubkeys,
  listTitle,
  parseListPointer,
  pointerKey,
  profileName,
} from "./SyncPointers";
import type {
  ListSource,
  SourceConfig,
  SyncRunConfig,
  SyncTarget,
} from "./SyncTypes";

/** Loads the event a list source points at */
export function fetchListEvent(
  pointer: ListPointer,
): Promise<NostrEvent | undefined> {
  // A replaceable kind that is not addressable, such as kind 3, has no "d"
  // tag. Sending an empty identifier would filter every event out
  if (isAddressPointer(pointer) && !isAddressableKind(pointer.kind)) {
    return loadSyncEvent({ ...pointer, identifier: undefined });
  }
  return loadSyncEvent(pointer);
}

/** Loads the events several list sources point at, keyed by {@link pointerKey} */
export async function fetchListEvents(
  pointers: ListPointer[],
): Promise<Map<string, NostrEvent>> {
  const results = await Promise.all(
    pointers.map(async (pointer) => ({
      pointer,
      event: await fetchListEvent(pointer),
    })),
  );

  const found = new Map<string, NostrEvent>();
  for (const { pointer, event } of results) {
    if (event) found.set(pointerKey(pointer), event);
  }
  return found;
}

/** Default labels for several pubkeys, omitting profiles with no usable name */
export async function defaultPubkeyLabels(
  pubkeys: string[],
): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  await Promise.all(
    pubkeys.map(async (pubkey) => {
      const name = profileName((await loadSyncProfile(pubkey))?.event);
      if (name) labels.set(pubkey, name);
    }),
  );
  return labels;
}

/**
 * Default labels for several lists, keyed by {@link pointerKey}: the author's
 * name joined with the list title
 */
export async function defaultListLabels(
  pointers: ListPointer[],
): Promise<Map<string, string>> {
  const events = await fetchListEvents(pointers);
  const names = await defaultPubkeyLabels([
    ...new Set([...events.values()].map((event) => event.pubkey)),
  ]);

  const labels = new Map<string, string>();
  for (const [key, event] of events) {
    const label = composeListLabel(names.get(event.pubkey), listTitle(event));
    if (label) labels.set(key, label);
  }
  return labels;
}

/** Default labels for follow lists, keyed by the followed author's pubkey */
export async function defaultFollowsLabels(
  pubkeys: string[],
): Promise<Map<string, string>> {
  const names = await defaultPubkeyLabels(pubkeys);
  return new Map(
    [...names].map(([pubkey, name]) => [pubkey, `${name} / ${FOLLOWS_TITLE}`]),
  );
}

/** The label a source would get by default, or undefined when relays have none */
export async function defaultSourceLabel(
  source: SourceConfig,
): Promise<string | undefined> {
  if (source.type === "pubkey") {
    return (await defaultPubkeyLabels([source.pubkey])).get(source.pubkey);
  }
  const pointer = parseListPointer(source.pointer);
  if (!pointer) return undefined;
  return (await defaultListLabels([pointer])).get(pointerKey(pointer));
}

/**
 * Expands sources into the pubkeys to sync. Each list is loaded from the
 * network on every run, so changes are picked up, and its newest copy is
 * stored on the local relays, which a list the network can't supply falls
 * back to. Explicit pubkey sources take precedence over list members with the
 * same pubkey. `onList` reports each list's members, or undefined when it
 * couldn't be loaded.
 */
export async function resolveTargets(
  config: SyncRunConfig,
  log: (message: string) => void,
  sources: SourceConfig[] = config.sources,
  onList?: (source: ListSource, pubkeys: string[] | undefined) => void,
): Promise<SyncTarget[]> {
  const targets = new Map<string, SyncTarget>();
  const lists = sources.filter(
    (source): source is ListSource => source.type === "list",
  );
  const local = lists.length
    ? await loadLocalLists(config, lists)
    : new Map<string, NostrEvent>();

  const loaded = await Promise.all(
    lists.map(async (source) => {
      const pointer = parseListPointer(source.pointer);
      if (!pointer) return { source, error: "pointer could not be decoded" };
      return {
        source,
        ...(await resolveList(config, pointer, local.get(pointerKey(pointer)))),
      };
    }),
  );

  for (const { source, event, from, error } of loaded) {
    const name = source.label ?? source.pointer;
    if (!event) {
      log(`Skipping list ${name}: ${error}.`);
      onList?.(source, undefined);
      continue;
    }
    if (error) log(`List ${name}: ${error}.`);
    const pubkeys = listPubkeys(event);
    log(
      `List ${name}: ${pubkeys.length} pubkeys${from === "local" ? " (from the local relays)" : ""}.`,
    );
    onList?.(source, pubkeys);
    for (const pubkey of pubkeys) {
      if (!targets.has(pubkey))
        targets.set(pubkey, { pubkey, label: source.label });
    }
  }

  // Explicit pubkeys are applied last so their labels win over list-derived ones
  for (const source of sources) {
    if (source.type !== "pubkey") continue;
    targets.set(source.pubkey, { pubkey: source.pubkey, label: source.label });
  }

  return [...targets.values()];
}
