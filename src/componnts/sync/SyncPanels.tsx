import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import type { SyncRelayStatus } from "applesauce-loaders/loaders";
import UserAvatar from "../UserAvatar";
import UserName from "../UserName";
import {
  type CurrentAuthor,
  type FeedItem,
  type JobScope,
  type JobSummary,
  type LogLine,
  type MediaProgress,
  stopSync,
  type SyncJob,
  syncStore,
} from "../../services/SyncController";
import { KIND_NAMES } from "../../services/QueryAssist";
import type { AuthorSyncResult } from "../../services/SyncTypes";
import {
  CopyNpubItem,
  CursorAge,
  findSourceByKey,
  formatCount,
  MoreMenu,
  formatDuration,
  formatRelative,
  SourceTitle,
  StatusBadge,
} from "./SyncShared";

/** How many author rows are rendered before "Show more" */
const AUTHOR_PAGE = 100;

export function Card(props: {
  title: JSX.Element;
  actions?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <section class="card border border-base-300 bg-base-100">
      <div class="card-body gap-4 p-4 sm:p-6">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-base font-semibold">{props.title}</h2>
          {props.actions}
        </div>
        {props.children}
      </div>
    </section>
  );
}

export function Stats(props: { items: [string, JSX.Element][] }) {
  return (
    <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
      <For each={props.items}>
        {([label, value]) => (
          <div class="rounded-box border border-base-300 bg-base-100 p-3">
            <div class="text-sm text-base-content/60">{label}</div>
            <div class="truncate text-xl font-semibold tabular-nums">
              {value}
            </div>
          </div>
        )}
      </For>
    </div>
  );
}

export function MediaLine(props: { media?: MediaProgress }) {
  return (
    <Show when={props.media}>
      {(media) => (
        <p class="text-sm text-base-content/70">
          Media: {formatCount(media().cached, "blob")} cached,{" "}
          {formatCount(media().pinned, "URL")} pinned
          {media().failed ? `, ${media().failed} failed` : ""}
          {media().unverifiable
            ? `, ${media().unverifiable} couldn't be read to pin`
            : ""}
        </p>
      )}
    </Show>
  );
}

/** What a job synced, by name rather than key */
export function JobTitle(props: {
  scope: JobScope;
  sourceKey?: string;
  pubkeys?: string[];
}) {
  return (
    <Show
      when={props.scope === "source"}
      fallback={
        <Show when={props.scope === "once"} fallback="All sources">
          <Show
            when={props.pubkeys?.length === 1 && props.pubkeys[0]}
            fallback={`${formatCount(props.pubkeys?.length ?? 0, "key")} once`}
          >
            {(pubkey) => (
              <>
                <UserName pubkey={pubkey()} clickable={false} /> once
              </>
            )}
          </Show>
        </Show>
      }
    >
      <Show when={findSourceByKey(props.sourceKey)} fallback="Removed source">
        {(source) => <SourceTitle source={source()} />}
      </Show>
    </Show>
  );
}

const PHASES = {
  resolving: "Loading lists…",
  syncing: "Syncing",
  finishing: "Finishing media caching…",
  locking: "Checking cross-tab lock…",
  preparing: "Checking media cache…",
  done: "",
};

/** A job's progress: what it is doing, how far along, and a stop button */
export function JobCard(props: {
  job: SyncJob;
  now: number;
  /** Shows the job's title, linking to its source when there is one */
  onOpen?: (sourceKey: string) => void;
}) {
  const job = () => props.job;
  const [showRelays, setShowRelays] = createSignal(false);
  const relayCount = () => Object.keys(job().relays).length;

  return (
    <div class="space-y-3 rounded-box border border-base-300 bg-base-100 p-4">
      <div class="flex flex-wrap items-center gap-2">
        <div class="min-w-0 flex-1">
          <Show
            when={props.onOpen}
            fallback={
              <div class="font-semibold">
                {job().full ? "Full resync" : "Sync"}
              </div>
            }
          >
            <Show
              when={job().scope === "source" && job().sourceKey}
              fallback={
                <div class="truncate font-semibold">
                  <JobTitle {...job()} />
                </div>
              }
            >
              {(key) => (
                <button
                  type="button"
                  class="link link-hover truncate text-left font-semibold"
                  onClick={() => props.onOpen!(key())}
                >
                  <JobTitle {...job()} />
                </button>
              )}
            </Show>
          </Show>
          <div class="text-sm text-base-content/60">
            {job().stopping ? "Stopping…" : PHASES[job().phase]}
            {job().authors && job().phase === "syncing"
              ? ` ${job().done.toLocaleString()} of ${formatCount(job().authors, "author")}`
              : ""}
            {props.onOpen && job().full ? " · full resync" : ""} · started{" "}
            {formatRelative(job().startedAt, props.now)}
          </div>
        </div>
        <Show
          when={job().running}
          fallback={
            <Show when={job().outcome}>
              {(outcome) => <StatusBadge status={outcome()} />}
            </Show>
          }
        >
          <button
            type="button"
            class="btn btn-outline btn-error"
            disabled={job().stopping}
            onClick={() => stopSync(job().id)}
          >
            <span class="loading loading-spinner" />
            {job().stopping ? "Stopping…" : "Stop"}
          </button>
        </Show>
      </div>

      <Show when={job().running}>
        <Show
          when={job().authors}
          fallback={<progress class="progress w-full" />}
        >
          <progress
            class="progress progress-primary w-full"
            value={job().done}
            max={job().authors}
            aria-label="Authors finished"
          />
        </Show>
      </Show>
      <Show when={job().current}>
        {(current) => <CurrentAuthorLine author={current()} />}
      </Show>
      <Show when={job().error}>
        <p class="text-error">{job().error}</p>
      </Show>

      <div class="flex flex-wrap gap-x-4 gap-y-1 text-sm text-base-content/70">
        <span>
          <strong class="tabular-nums">
            {job().imported.toLocaleString()}
          </strong>{" "}
          imported
        </span>
        <Show when={job().publishFailures}>
          <span class="text-error">
            {formatCount(job().publishFailures, "publish failure")}
          </span>
        </Show>
        <Show when={!job().running && job().finishedAt}>
          {(finished) => (
            <span>took {formatDuration(finished() - job().startedAt)}</span>
          )}
        </Show>
      </div>
      <MediaLine media={job().media} />

      <Show when={job().running && relayCount()}>
        <div>
          <button
            type="button"
            class="btn btn-ghost"
            aria-expanded={showRelays()}
            onClick={() => setShowRelays(!showRelays())}
          >
            {showRelays() ? "Hide" : "Show"} relays for this author (
            {relayCount()})
          </button>
          <Show when={showRelays()}>
            <RelayTable relays={job().relays} />
          </Show>
        </div>
      </Show>
    </div>
  );
}

const AUTHOR_PHASES = {
  discovering: "Finding relays",
  inventory: "Checking local relays",
  syncing: "Syncing",
};

/** Who is syncing now and how far along they are */
function CurrentAuthorLine(props: { author: CurrentAuthor }) {
  return (
    <div class="flex items-center gap-3 rounded-box bg-base-200 p-3">
      <UserAvatar pubkey={props.author.pubkey} size="sm" />
      <div class="min-w-0 flex-1">
        <UserName pubkey={props.author.pubkey} class="font-medium" />
        <div class="text-sm text-base-content/70">
          {props.author.since === null
            ? "Full history"
            : `Since ${formatRelative(props.author.since * 1000)}`}
          <Show when={props.author.relays !== undefined}>
            {" "}
            · {formatCount(props.author.relays!, "relay")}
          </Show>
          <Show when={props.author.existing !== undefined}>
            {" "}
            · {formatCount(props.author.existing!, "event")} already local
          </Show>
        </div>
      </div>
      <span class="badge badge-info whitespace-nowrap">
        {AUTHOR_PHASES[props.author.phase]}
      </span>
    </div>
  );
}

const RELAY_ORDER: Record<SyncRelayStatus["state"], number> = {
  loading: 0,
  checking: 1,
  pending: 2,
  error: 3,
  incomplete: 4,
  skipped: 5,
  complete: 6,
};

function RelayTable(props: { relays: Record<string, SyncRelayStatus> }) {
  const rows = createMemo(() =>
    Object.values(props.relays).sort(
      (a, b) =>
        RELAY_ORDER[a.state] - RELAY_ORDER[b.state] || b.count - a.count,
    ),
  );

  return (
    <div class="overflow-x-auto">
      <table class="table">
        <thead>
          <tr>
            <th>Relay</th>
            <th>Method</th>
            <th>State</th>
            <th class="text-right">Events</th>
          </tr>
        </thead>
        <tbody>
          <For each={rows()}>{(row) => <RelayRow row={row} />}</For>
        </tbody>
      </table>
    </div>
  );
}

function RelayRow(props: { row: SyncRelayStatus }) {
  const status = () => props.row;
  return (
    <tr>
      <td class="max-w-xs">
        <div class="truncate font-mono text-sm" title={props.row.relay}>
          {props.row.relay.replace(/^wss?:\/\//, "").replace(/\/$/, "")}
        </div>
        <Show when={status().error}>
          <div class="text-sm text-error">{status().error!.message}</div>
        </Show>
        <Show when={status().fallbackReason && !status().error}>
          <div class="text-sm text-base-content/60">
            NIP-77 failed, fell back to REQ
          </div>
        </Show>
        <Show when={status().incomplete}>
          {(gap) => (
            <div class="text-sm text-warning">
              Too many events at{" "}
              {new Date(gap().timestamp * 1000).toLocaleString()} to page
              through; raise the page size
            </div>
          )}
        </Show>
      </td>
      <td>
        {status().method === "negentropy"
          ? "NIP-77"
          : status().method === "request"
            ? "REQ"
            : "–"}
      </td>
      <td>
        <span
          class="badge whitespace-nowrap"
          classList={{
            "badge-success": status().state === "complete",
            "badge-error": status().state === "error",
            "badge-warning": status().state === "incomplete",
            "badge-info":
              status().state === "loading" || status().state === "checking",
          }}
        >
          {status().state}
        </span>
      </td>
      <td class="text-right tabular-nums">{status().count.toLocaleString()}</td>
    </tr>
  );
}

/** Events as jobs copy them in, newest first */
export function LiveFeed(props: {
  items: FeedItem[];
  live: boolean;
  now: number;
}) {
  return (
    <Card
      title={
        <span class="flex items-center gap-2">
          Live feed
          <Show when={props.live}>
            <span class="status status-success animate-pulse" />
          </Show>
        </span>
      }
    >
      <Show
        when={props.items.length}
        fallback={
          <p class="text-base-content/70">
            {props.live
              ? "Waiting for new events…"
              : "Events appear here as a sync copies them."}
          </p>
        }
      >
        <ol class="max-h-[28rem] divide-y divide-base-300 overflow-y-auto">
          <For each={props.items}>
            {(item) => (
              <li class="flex items-start gap-3 py-2">
                <UserAvatar pubkey={item.pubkey} size="sm" />
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-baseline gap-x-2">
                    <UserName
                      pubkey={item.pubkey}
                      class="font-medium"
                      clickable={false}
                    />
                    <span class="badge badge-ghost">
                      {KIND_NAMES[item.kind] ?? `kind ${item.kind}`}
                    </span>
                    <span
                      class="text-sm text-base-content/60"
                      title={new Date(item.created_at * 1000).toLocaleString()}
                    >
                      {formatRelative(item.created_at * 1000, props.now)}
                    </span>
                  </div>
                  <Show when={item.content.trim()}>
                    <p class="line-clamp-2 break-words text-sm text-base-content/80">
                      {item.content}
                    </p>
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ol>
      </Show>
    </Card>
  );
}

type AuthorFilter = "all" | "problems" | "never";

export interface AuthorRow {
  pubkey: string;
  result?: AuthorSyncResult;
  /** Unix seconds */
  lastSynced?: number;
  syncing: boolean;
}

/** Every author a source covers, with their latest result */
export function AuthorTable(props: { rows: AuthorRow[]; title?: string }) {
  const [filter, setFilter] = createSignal<AuthorFilter>("all");
  const [limit, setLimit] = createSignal(AUTHOR_PAGE);

  const isProblem = (row: AuthorRow) =>
    row.result?.status === "failed" || row.result?.status === "partial";
  const isNever = (row: AuthorRow) => !syncStore.state.cursors[row.pubkey];
  const counts = createMemo(() => ({
    all: props.rows.length,
    problems: props.rows.filter(isProblem).length,
    never: props.rows.filter(isNever).length,
  }));
  const shown = createMemo(() => {
    const rows =
      filter() === "problems"
        ? props.rows.filter(isProblem)
        : filter() === "never"
          ? props.rows.filter(isNever)
          : props.rows;
    // Syncing first, then problems, then most recently synced
    return [...rows].sort(
      (a, b) =>
        Number(b.syncing) - Number(a.syncing) ||
        Number(isProblem(b)) - Number(isProblem(a)) ||
        (b.lastSynced ?? 0) - (a.lastSynced ?? 0) ||
        a.pubkey.localeCompare(b.pubkey),
    );
  });

  const FILTERS: [AuthorFilter, string][] = [
    ["all", "All"],
    ["problems", "Problems"],
    ["never", "Not synced"],
  ];

  return (
    <Card
      title={props.title ?? "Authors"}
      actions={
        <div role="tablist" class="tabs tabs-box">
          <For each={FILTERS}>
            {([id, label]) => (
              <button
                type="button"
                role="tab"
                class="tab"
                classList={{ "tab-active": filter() === id }}
                aria-selected={filter() === id}
                onClick={() => {
                  setFilter(id);
                  setLimit(AUTHOR_PAGE);
                }}
              >
                {label} ({counts()[id].toLocaleString()})
              </button>
            )}
          </For>
        </div>
      }
    >
      <Show
        when={shown().length}
        fallback={
          <p class="text-base-content/70">
            {filter() === "problems"
              ? "No problems: every author synced."
              : filter() === "never"
                ? "Every author has synced at least once."
                : "No authors yet. List members load when the list syncs."}
          </p>
        }
      >
        <ul class="divide-y divide-base-300">
          <For each={shown().slice(0, limit())}>
            {(row) => <AuthorItem row={row} />}
          </For>
        </ul>
        <Show when={shown().length > limit()}>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => setLimit(limit() + AUTHOR_PAGE)}
          >
            Show more ({(shown().length - limit()).toLocaleString()} left)
          </button>
        </Show>
      </Show>
    </Card>
  );
}

function AuthorItem(props: { row: AuthorRow }) {
  const result = () => props.row.result;
  return (
    <li class="flex items-start gap-3 py-3">
      <UserAvatar pubkey={props.row.pubkey} size="sm" />
      <div class="min-w-0 flex-1 space-y-1">
        <UserName pubkey={props.row.pubkey} class="font-medium" />
        <div class="text-sm text-base-content/70">
          <Show when={result()}>
            {(r) => <>{formatCount(r().imported, "event")} last time · </>}
          </Show>
          <CursorAge cursor={syncStore.state.cursors[props.row.pubkey]} />
          <Show when={props.row.lastSynced}>
            {(at) => <> · checked {formatRelative(at() * 1000)}</>}
          </Show>
        </div>
        <Show when={result()?.errors.length}>
          <details class="text-sm">
            <summary class="cursor-pointer text-error">
              {result()!.errors[0]}
            </summary>
            <ul class="mt-1 list-disc space-y-1 pl-5 text-base-content/70">
              <For each={result()!.errors.slice(1)}>
                {(error) => <li class="break-all">{error}</li>}
              </For>
            </ul>
          </details>
        </Show>
      </div>
      <Show
        when={!props.row.syncing}
        fallback={<span class="badge badge-info">Syncing</span>}
      >
        <Show when={result()}>
          {(r) => <StatusBadge status={r().status} />}
        </Show>
      </Show>
      <MoreMenu label="More actions for this author">
        <CopyNpubItem pubkey={props.row.pubkey} />
      </MoreMenu>
    </li>
  );
}

/** Finished jobs, newest first */
export function HistoryList(props: {
  jobs: JobSummary[];
  now: number;
  /** Shows each job's title */
  titles?: boolean;
  onOpen?: (sourceKey: string) => void;
}) {
  return (
    <Card title="Recent syncs">
      <Show
        when={props.jobs.length}
        fallback={<p class="text-base-content/70">Nothing synced yet.</p>}
      >
        <ul class="divide-y divide-base-300">
          <For each={props.jobs}>
            {(job) => (
              <li class="flex flex-wrap items-center gap-x-3 gap-y-1 py-3">
                <div class="min-w-0 flex-1">
                  <Show
                    when={props.titles}
                    fallback={
                      <div class="font-medium">
                        {job.full ? "Full resync" : "Sync"}
                      </div>
                    }
                  >
                    <Show
                      when={
                        props.onOpen &&
                        job.sourceKey &&
                        findSourceByKey(job.sourceKey)
                      }
                      fallback={
                        <div class="truncate font-medium">
                          <JobTitle {...job} />
                        </div>
                      }
                    >
                      <button
                        type="button"
                        class="link link-hover truncate text-left font-medium"
                        onClick={() => props.onOpen!(job.sourceKey!)}
                      >
                        <JobTitle {...job} />
                      </button>
                    </Show>
                  </Show>
                  <div class="text-sm text-base-content/60">
                    {formatRelative(job.finishedAt, props.now)} · took{" "}
                    {formatDuration(job.finishedAt - job.startedAt)} ·{" "}
                    {formatCount(job.imported, "event")} ·{" "}
                    {formatCount(job.authors, "author")}
                    {props.titles && job.full ? " · full resync" : ""}
                  </div>
                  <Show when={job.error}>
                    <div class="text-sm text-error">{job.error}</div>
                  </Show>
                </div>
                <StatusBadge status={job.outcome} />
              </li>
            )}
          </For>
        </ul>
      </Show>
    </Card>
  );
}

export function LogView(props: { lines: LogLine[] }) {
  return (
    <Show when={props.lines.length}>
      <details class="collapse collapse-arrow border border-base-300 bg-base-100">
        <summary class="collapse-title font-semibold">
          Log ({props.lines.length})
        </summary>
        <div class="collapse-content">
          <ol class="max-h-96 overflow-y-auto font-mono text-sm">
            <For each={props.lines}>
              {(line) => (
                <li class="break-all py-0.5">
                  <span class="text-base-content/50">
                    {new Date(line.time).toLocaleTimeString()}
                  </span>{" "}
                  {line.message}
                </li>
              )}
            </For>
          </ol>
        </div>
      </details>
    </Show>
  );
}

/** The newest items of several jobs' feeds, optionally only these authors' */
export function mergeFeeds(
  jobs: SyncJob[],
  authors?: Set<string>,
  limit = 60,
): FeedItem[] {
  const items: FeedItem[] = [];
  for (const job of jobs)
    for (const item of job.feed)
      if (!authors || authors.has(item.pubkey)) items.push(item);
  return items.sort((a, b) => b.at - a.at).slice(0, limit);
}
