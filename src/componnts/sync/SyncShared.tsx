import { npubEncode } from "applesauce-core/helpers";
import { createSignal, onCleanup, Show } from "solid-js";
import UserAvatar from "../UserAvatar";
import UserName from "../UserName";
import type { AuthorSyncStatus, SourceConfig } from "../../services/SyncTypes";
import { type RunOutcome, syncStore } from "../../services/SyncController";
import {
  describeListPointer,
  followsAuthor,
  parseListPointer,
  shorten,
  sourceKey,
} from "../../services/SyncPointers";

export function Icon(props: { path: string; class?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      class={`h-5 w-5 shrink-0 ${props.class ?? ""}`}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      stroke-width="2"
      aria-hidden="true"
    >
      <path stroke-linecap="round" stroke-linejoin="round" d={props.path} />
    </svg>
  );
}

/** Two arrows chasing each other */
export const SYNC_ICON =
  "M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15";

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

/** "3 minutes ago" or "in 5 minutes", from a millisecond timestamp */
export function formatRelative(ms: number, now = Date.now()): string {
  const seconds = Math.round((ms - now) / 1000);
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size)
      return relative.format(Math.round(seconds / size), unit);
  }
  return Math.abs(seconds) < 10
    ? "just now"
    : relative.format(seconds, "second");
}

/** "2m 5s" style duration */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

export function formatCount(count: number, one: string, many = `${one}s`) {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

const STATUS_CLASSES: Record<AuthorSyncStatus | RunOutcome, string> = {
  success: "badge-success",
  partial: "badge-warning",
  failed: "badge-error",
  skipped: "badge-ghost",
  stopped: "badge-ghost",
};

const STATUS_LABELS: Record<AuthorSyncStatus | RunOutcome, string> = {
  success: "Synced",
  partial: "Partial",
  failed: "Failed",
  skipped: "Skipped",
  stopped: "Stopped",
};

export function StatusBadge(props: { status: AuthorSyncStatus | RunOutcome }) {
  return (
    <span class={`badge whitespace-nowrap ${STATUS_CLASSES[props.status]}`}>
      {STATUS_LABELS[props.status]}
    </span>
  );
}

/** A cursor as "synced up to 3 days ago", or "Never synced" */
export function CursorAge(props: { cursor: number | null | undefined }) {
  return (
    <Show
      when={props.cursor}
      fallback={<span class="text-base-content/60">Never synced</span>}
    >
      {(cursor) => (
        <span title={new Date(cursor() * 1000).toLocaleString()}>
          Up to {formatRelative(cursor() * 1000)}
        </span>
      )}
    </Show>
  );
}

/** A clock that ticks every few seconds, for relative times */
export function createNow(interval = 5_000) {
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), interval);
  onCleanup(() => clearInterval(timer));
  return now;
}

export type SourceKind = "people" | "follows" | "lists";

export function kindOf(source: SourceConfig): SourceKind {
  if (source.type === "pubkey") return "people";
  return followsAuthor(source) ? "follows" : "lists";
}

/** The source with this key, if it is still tracked */
export function findSourceByKey(key: string | undefined) {
  return key
    ? syncStore.config.sources.find((source) => sourceKey(source) === key)
    : undefined;
}

/** The pubkeys a source syncs: the key itself, or the list's last known members */
export function sourcePubkeys(source: SourceConfig): string[] {
  if (source.type === "pubkey") return [source.pubkey];
  return syncStore.listMembers[sourceKey(source)] ?? [];
}

/** Who made a list source, when the pointer names them */
export function listAuthor(source: SourceConfig): string | undefined {
  if (source.type !== "list") return undefined;
  const pointer = parseListPointer(source.pointer);
  return pointer && "pubkey" in pointer ? pointer.pubkey : undefined;
}

/**
 * A source's name: its label, else the person's profile name, else the list
 * author's name and the list. A pubkey only shows when no name is known.
 */
export function SourceTitle(props: { source: SourceConfig; class?: string }) {
  const details = () => {
    if (props.source.type !== "list") return undefined;
    const pointer = parseListPointer(props.source.pointer);
    return pointer ? describeListPointer(pointer) : undefined;
  };
  return (
    <span class={props.class}>
      <Show
        when={props.source.label}
        fallback={
          <Show
            when={props.source.type === "pubkey" && props.source}
            fallback={
              <Show
                when={listAuthor(props.source)}
                fallback={shorten(details()?.identifier ?? "List", 24)}
              >
                {(pubkey) => (
                  <>
                    <UserName pubkey={pubkey()} clickable={false} /> /{" "}
                    {kindOf(props.source) === "follows"
                      ? "Follows"
                      : shorten(details()?.identifier ?? "List", 24)}
                  </>
                )}
              </Show>
            }
          >
            {(person) => (
              <UserName pubkey={person().pubkey} clickable={false} />
            )}
          </Show>
        }
      >
        {props.source.label}
      </Show>
    </span>
  );
}

function sourceAuthor(source: SourceConfig) {
  return source.type === "pubkey" ? source.pubkey : listAuthor(source);
}

export function CopySourceNpub(props: {
  source: SourceConfig;
  compact?: boolean;
}) {
  return (
    <Show when={sourceAuthor(props.source)} keyed>
      {(key) => (
        <CopyNpub
          pubkey={key}
          compact={props.compact}
          list={props.source.type === "list"}
        />
      )}
    </Show>
  );
}

export function CopyNpub(props: {
  pubkey: string;
  compact?: boolean;
  list?: boolean;
}) {
  const [copied, setCopied] = createSignal<string>();
  let timer: ReturnType<typeof setTimeout>;
  onCleanup(() => clearTimeout(timer));
  const label = () =>
    copied() === props.pubkey
      ? "Copied"
      : props.list
        ? "Copy list author npub"
        : "Copy npub";
  const copy = async () => {
    const key = props.pubkey;
    const npub = npubEncode(key);
    try {
      await navigator.clipboard.writeText(npub);
      setCopied(key);
      clearTimeout(timer);
      timer = setTimeout(() => setCopied(undefined), 1500);
    } catch {
      window.prompt("Copy npub", npub);
    }
  };
  return (
    <button
      type="button"
      class="btn btn-ghost btn-sm shrink-0 align-middle"
      classList={{ "btn-square": props.compact }}
      title={label()}
      aria-label={label()}
      onClick={copy}
    >
      <Icon
        path={
          copied() === props.pubkey
            ? "M5 12l4 4L19 6"
            : "M9 9h11v12H9z M5 15H3V3h11v2"
        }
      />
      <Show when={!props.compact}>{label()}</Show>
    </button>
  );
}

export function SourceAvatar(props: {
  source: SourceConfig;
  size?: "sm" | "md" | "lg";
}) {
  const box = () =>
    props.size === "lg"
      ? "h-16 w-16"
      : props.size === "md"
        ? "h-12 w-12"
        : "h-8 w-8";
  return (
    <Show
      when={sourceAuthor(props.source)}
      fallback={
        <div
          class={`flex shrink-0 items-center justify-center rounded-full bg-base-300 ${box()}`}
        >
          <Icon path={LIST_ICON} />
        </div>
      }
    >
      {(key) => <UserAvatar pubkey={key()} size={props.size ?? "sm"} />}
    </Show>
  );
}

export const LIST_ICON = "M4 6h16M4 12h16M4 18h7";
export const SETTINGS_ICON =
  "M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065zM15 12a3 3 0 11-6 0 3 3 0 016 0z";
