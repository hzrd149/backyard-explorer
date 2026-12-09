import { MAX_KEY_LENGTH } from "./KvBackend";

/** The groups the app's portable data is split into, one namespace each */
export const STORAGE_GROUPS = [
  "settings",
  "history",
  "pins",
  "sync",
  "sync-cursors",
  "sync-results",
] as const;

export type StorageGroup = (typeof STORAGE_GROUPS)[number];

/**
 * Groups read into memory: a few known keys before the app renders, or in
 * full when first needed. "pins" is read a key at a time instead (KvLoader).
 */
export type MapGroup = Exclude<StorageGroup, "pins">;

export const NAMESPACE_PREFIX = "backyard-explorer/";

/** The namespace each group uses unless the user overrides it */
export const DEFAULT_NAMESPACES: Record<StorageGroup, string> =
  Object.fromEntries(
    STORAGE_GROUPS.map((group) => [group, `${NAMESPACE_PREFIX}${group}`]),
  ) as Record<StorageGroup, string>;

export const GROUP_DESCRIPTIONS: Record<StorageGroup, string> = {
  settings:
    "Lookup providers, media trust, result filters and the timeline map",
  history: "Recent searches",
  pins: "Media URLs pinned to the hash of their bytes",
  sync: "Sync sources, options, run history and list members",
  "sync-cursors": "Where each author's sync resumes",
  "sync-results": "Each author's last sync result",
};

export type NamespaceOverrides = Partial<Record<StorageGroup, string>>;

/** The namespace a group uses, given the user's overrides */
export function namespaceFor(
  group: StorageGroup,
  overrides: NamespaceOverrides = {},
): string {
  return overrides[group]?.trim() || DEFAULT_NAMESPACES[group];
}

/** Overrides with blanks and defaults dropped; throws on invalid or shared names */
export function cleanOverrides(
  overrides: NamespaceOverrides,
): NamespaceOverrides {
  const clean: NamespaceOverrides = {};
  const used = new Map<string, StorageGroup>();
  for (const group of STORAGE_GROUPS) {
    const name = namespaceFor(group, overrides);
    if (name.length > MAX_KEY_LENGTH || name.includes("\0"))
      throw new Error(`The ${group} namespace is too long`);
    const other = used.get(name);
    if (other)
      throw new Error(
        `The ${other} and ${group} groups can't share the namespace "${name}"`,
      );
    used.set(name, group);
    if (name !== DEFAULT_NAMESPACES[group]) clean[group] = name;
  }
  return clean;
}
