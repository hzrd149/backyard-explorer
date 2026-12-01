import { Show } from "solid-js";
import type { AuthorSyncStatus } from "../../services/SyncTypes";
import type { RunOutcome } from "../../services/SyncController";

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
