import {
  type AddressPointer,
  decodePointer,
  encodePointer,
  type EventPointer,
  getDisplayName,
  getProfileContent,
  getReplaceableAddressFromPointer,
  getTagValue,
  isPTag,
  kinds,
  npubEncode,
} from "applesauce-core/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { ProfileContent } from "applesauce-core/helpers/profile";
import { normalizeSyncPubkey, resolveSyncPubkey } from "./SyncPubkeys";
import type { SourceConfig } from "./SyncTypes";

/** A decoded NIP-19 pointer to a list event */
export type ListPointer = AddressPointer | EventPointer;

export function isAddressPointer(
  pointer: ListPointer,
): pointer is AddressPointer {
  return (pointer as AddressPointer).identifier !== undefined;
}

/**
 * Decodes a NIP-19 naddr, nevent, or note string into a list pointer.
 * Returns null when the value is not one of those.
 */
export function parseListPointer(value: string): ListPointer | null {
  let decoded;
  try {
    decoded = decodePointer(value.trim());
  } catch {
    return null;
  }
  if (decoded.type === "naddr") return decoded.data;
  if (decoded.type === "nevent") return decoded.data;
  if (decoded.type === "note") return { id: decoded.data };
  return null;
}

/** Re-encodes a pointer so equivalent inputs share one canonical config value */
export function encodeListPointer(pointer: ListPointer): string {
  return encodePointer(pointer);
}

/** Stable identity for a list pointer, independent of how it was encoded */
export function pointerKey(pointer: ListPointer): string {
  return isAddressPointer(pointer)
    ? getReplaceableAddressFromPointer(pointer)
    : pointer.id;
}

/** Stable identity for a source, used to dedupe and to look entries up */
export function sourceKey(source: SourceConfig): string {
  if (source.type === "pubkey") return `pubkey:${source.pubkey}`;
  const pointer = parseListPointer(source.pointer);
  return `list:${pointer ? pointerKey(pointer) : source.pointer}`;
}

/** The raw value a source stores */
export function describeSource(source: SourceConfig): string {
  return source.type === "pubkey" ? source.pubkey : source.pointer;
}

/** Extracts the deduplicated pubkeys named by a list event's "p" tags */
export function listPubkeys(event: NostrEvent): string[] {
  const pubkeys = new Set<string>();
  for (const tag of event.tags) {
    if (!isPTag(tag)) continue;
    const pubkey = normalizeSyncPubkey(tag[1]);
    if (pubkey) pubkeys.add(pubkey);
  }
  return [...pubkeys];
}

/** The display name from a kind 0 event, or undefined without a usable name */
export function profileName(
  profile?: ProfileContent | NostrEvent,
): string | undefined {
  if (!profile) return undefined;
  const content = "kind" in profile ? getProfileContent(profile) : profile;
  return getDisplayName(content)?.trim() || undefined;
}

/** The title used for a follow list, which has neither a "title" nor a "d" tag */
export const FOLLOWS_TITLE = "follows";

/** The title of a list event: its "title" tag, falling back to its "d" tag */
export function listTitle(event: NostrEvent): string | undefined {
  const title = getTagValue(event, "title")?.trim();
  if (title) return title;
  const identifier = getTagValue(event, "d")?.trim();
  if (identifier) return identifier;
  return event.kind === kinds.Contacts ? FOLLOWS_TITLE : undefined;
}

/** Joins an author name and a list title into the standard list label */
export function composeListLabel(
  author?: string,
  title?: string,
): string | undefined {
  if (author && title) return `${author} / ${title}`;
  return author ?? title;
}

/** Breakdown of a list pointer into kind, author and identifier */
export function describeListPointer(pointer: ListPointer): {
  kind: string;
  author: string;
  identifier: string;
} {
  if (!isAddressPointer(pointer)) {
    return {
      kind: "event",
      author: pointer.author ? npubEncode(pointer.author) : "",
      identifier: pointer.id,
    };
  }
  return {
    kind: String(pointer.kind),
    author: npubEncode(pointer.pubkey),
    identifier:
      pointer.kind === kinds.Contacts ? FOLLOWS_TITLE : pointer.identifier,
  };
}

/**
 * Parses user input into a source. Accepts hex/npub public keys and NIP-05
 * identifiers as pubkey sources, and naddr/nevent/note strings as lists.
 */
export async function parseSourceInput(
  value: string,
): Promise<SourceConfig | null> {
  const trimmed = value.trim();
  const pointer = parseListPointer(trimmed);
  if (pointer) return { type: "list", pointer: encodeListPointer(pointer) };

  const pubkey = await resolveSyncPubkey(trimmed);
  return pubkey ? { type: "pubkey", pubkey } : null;
}

/**
 * Finds a configured source by an exact source or by a unique prefix of its
 * stored pointer, npub, or hex pubkey. Returns -1 when nothing matches.
 */
export function findSource(
  sources: SourceConfig[],
  input: string,
  parsed?: SourceConfig | null,
): number {
  if (parsed) {
    const key = sourceKey(parsed);
    const exact = sources.findIndex((source) => sourceKey(source) === key);
    if (exact !== -1) return exact;
  }

  const prefix = input.trim().toLowerCase();
  if (!prefix) return -1;
  const matches = sources.flatMap((source, index) => {
    const candidates =
      source.type === "pubkey"
        ? [source.pubkey, npubEncode(source.pubkey)]
        : [source.pointer];
    return candidates.some((candidate) =>
      candidate.toLowerCase().startsWith(prefix),
    )
      ? [index]
      : [];
  });
  if (matches.length > 1)
    throw new Error(
      `${input} matches ${matches.length} sources; use a longer prefix`,
    );
  return matches[0] ?? -1;
}

/** Shortens a long pointer for display */
export function shorten(value: string, length = 28): string {
  return value.length <= length ? value : `${value.slice(0, length - 1)}…`;
}

/** The pointer to a pubkey's kind 3 follow list */
export function followsPointer(pubkey: string): AddressPointer {
  return { kind: kinds.Contacts, pubkey, identifier: "", relays: [] };
}

/** The author of a kind 3 follow list source, or null for any other source */
export function followsAuthor(source: SourceConfig): string | null {
  if (source.type !== "list") return null;
  const pointer = parseListPointer(source.pointer);
  if (!pointer || !isAddressPointer(pointer) || pointer.kind !== kinds.Contacts)
    return null;
  return pointer.pubkey;
}
