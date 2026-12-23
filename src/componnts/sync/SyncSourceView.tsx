import { createMemo, createSignal, For, Show } from "solid-js";
import {
  relabelSource,
  removeSource,
  runningJob,
  stopSync,
  syncSource,
  syncStore,
} from "../../services/SyncController";
import {
  describeListPointer,
  parseListPointer,
  shorten,
  sourceKey,
} from "../../services/SyncPointers";
import type { SourceConfig } from "../../services/SyncTypes";
import {
  type AuthorRow,
  AuthorTable,
  Card,
  HistoryList,
  JobCard,
  LiveFeed,
  LogView,
  mergeFeeds,
  Stats,
} from "./SyncPanels";
import {
  CursorAge,
  formatCount,
  formatRelative,
  Icon,
  kindOf,
  CopySourceNpub,
  SourceAvatar,
  sourcePubkeys,
  SourceTitle,
  StatusBadge,
  SYNC_ICON,
} from "./SyncShared";

const KIND_LABELS = { people: "Person", follows: "Follows", lists: "List" };

/** One source: its stats, any syncs covering it, the live feed and authors */
export default function SyncSourceView(props: {
  source: SourceConfig;
  now: number;
  openSource: (key: string) => void;
  onRemoved: () => void;
}) {
  const key = () => sourceKey(props.source);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();

  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const pubkeys = createMemo(() => sourcePubkeys(props.source));
  const members = createMemo(() => new Set(pubkeys()));
  const ownJob = () => runningJob(key());
  /** Running jobs that sync this source: its own, or one of everything */
  const covering = () =>
    syncStore.jobs.filter(
      (job) => job.running && (job.sourceKey === key() || job.scope === "all"),
    );
  /** This session's jobs for the source, newest first */
  const sessionJobs = () =>
    syncStore.jobs.filter((job) => job.sourceKey === key());
  const lastFinished = () => sessionJobs().find((job) => !job.running);
  const syncingNow = createMemo(() => {
    const now = new Set<string>();
    for (const job of syncStore.jobs)
      if (job.running && job.current) now.add(job.current.pubkey);
    return now;
  });

  const rows = createMemo<AuthorRow[]>(() =>
    pubkeys().map((pubkey) => ({
      pubkey,
      result: ownJob()?.results[pubkey] ?? syncStore.authorResults[pubkey],
      lastSynced: syncStore.state.lastSynced[pubkey],
      syncing: syncingNow().has(pubkey),
    })),
  );
  const totals = createMemo(() => {
    let upToDate = 0;
    let problems = 0;
    let never = 0;
    let imported = 0;
    let last = 0;
    for (const row of rows()) {
      const status = row.result?.status;
      if (status === "success") upToDate++;
      else if (status === "partial" || status === "failed") problems++;
      if (!syncStore.state.cursors[row.pubkey]) never++;
      imported += row.result?.imported ?? 0;
      last = Math.max(last, row.lastSynced ?? 0);
    }
    return { upToDate, problems, never, imported, last };
  });

  const listDetails = () => {
    if (props.source.type !== "list") return undefined;
    const pointer = parseListPointer(props.source.pointer);
    return pointer ? describeListPointer(pointer) : undefined;
  };
  const memberState = () => syncStore.listMembers[key()];

  const rename = () => {
    const next = prompt(
      "Label for this source. Leave empty to use the name from relays.",
      props.source.label ?? "",
    );
    if (next === null) return;
    void act(() => relabelSource(key(), next));
  };
  const remove = () => {
    if (!confirm("Stop syncing this source? Synced events stay on your relay."))
      return;
    removeSource(key());
    props.onRemoved();
  };

  return (
    <div class="space-y-6">
      <div class="flex flex-wrap items-center gap-4">
        <SourceAvatar source={props.source} size="md" />
        <div class="min-w-0 flex-1">
          <h2 class="truncate text-xl font-semibold">
            <SourceTitle source={props.source} />
          </h2>
          <div class="flex flex-wrap items-center gap-2 text-sm text-base-content/70">
            <span class="badge badge-outline">
              {KIND_LABELS[kindOf(props.source)]}
            </span>
            <CopySourceNpub source={props.source} />
            <Show when={kindOf(props.source) === "lists" && listDetails()}>
              {(details) => (
                <span>
                  {details().kind === "event"
                    ? "Event list"
                    : `Kind ${details().kind} · ${shorten(details().identifier ?? "", 24)}`}
                </span>
              )}
            </Show>
            <Show when={props.source.type === "list"}>
              <Show
                when={memberState() !== undefined}
                fallback={<span>Members load when it syncs</span>}
              >
                <Show
                  when={memberState()}
                  fallback={
                    <span class="text-error">Couldn't load the list</span>
                  }
                >
                  {(list) => (
                    <span>{formatCount(list().length, "member")}</span>
                  )}
                </Show>
              </Show>
            </Show>
          </div>
        </div>
        <div class="flex items-center gap-2">
          <Show
            when={ownJob()}
            fallback={
              <button
                type="button"
                class="btn btn-primary"
                disabled={busy()}
                onClick={() => void act(() => syncSource(key()))}
              >
                <Icon path={SYNC_ICON} />
                Sync
              </button>
            }
          >
            {(job) => (
              <button
                type="button"
                class="btn btn-outline btn-error"
                disabled={job().stopping}
                onClick={() => stopSync(job().id)}
              >
                <span class="loading loading-spinner" />
                {job().stopping ? "Stopping…" : "Stop"}
              </button>
            )}
          </Show>
          <div class="dropdown dropdown-end">
            <div
              tabindex="0"
              role="button"
              class="btn btn-ghost btn-square"
              aria-label="More actions"
            >
              <Icon path="M12 5h.01M12 12h.01M12 19h.01" />
            </div>
            <ul
              tabindex="0"
              class="menu dropdown-content z-10 w-56 rounded-box border border-base-300 bg-base-100 p-2 shadow"
            >
              <li>
                <button
                  type="button"
                  disabled={!!ownJob()}
                  onClick={() => void act(() => syncSource(key(), true))}
                >
                  Full resync
                </button>
              </li>
              <li>
                <button type="button" onClick={rename}>
                  Edit label
                </button>
              </li>
              <li>
                <button
                  type="button"
                  onClick={() => void act(() => relabelSource(key()))}
                >
                  Reload name from relays
                </button>
              </li>
              <li>
                <button type="button" class="text-error" onClick={remove}>
                  Remove
                </button>
              </li>
            </ul>
          </div>
        </div>
      </div>

      <Show when={error()}>
        <div role="alert" class="alert alert-error">
          {error()}
        </div>
      </Show>
      <Show when={syncStore.busyElsewhere}>
        <div role="alert" class="alert alert-warning">
          Another tab is already syncing. Try again when it finishes.
        </div>
      </Show>

      <Stats
        items={[
          [
            props.source.type === "list" ? "Members" : "Authors",
            pubkeys().length.toLocaleString(),
          ],
          ["Up to date", totals().upToDate.toLocaleString()],
          [
            "Problems",
            <span classList={{ "text-warning": totals().problems > 0 }}>
              {totals().problems.toLocaleString()}
            </span>,
          ],
          ["Not synced yet", totals().never.toLocaleString()],
          ["Imported last time", totals().imported.toLocaleString()],
          [
            "Last synced",
            <span class="text-base">
              {totals().last
                ? formatRelative(totals().last * 1000, props.now)
                : "Never"}
            </span>,
          ],
        ]}
      />

      <Show
        when={covering().length}
        fallback={
          <Show when={lastFinished()}>
            {(job) => (
              <Card title="Latest sync">
                <JobCard job={job()} now={props.now} />
              </Card>
            )}
          </Show>
        }
      >
        <Card title="Syncing now">
          <For each={covering()}>
            {(job) => (
              <JobCard
                job={job}
                now={props.now}
                onOpen={job.scope === "source" ? undefined : props.openSource}
              />
            )}
          </For>
        </Card>
      </Show>

      <Show when={covering().length || sessionJobs().length}>
        <LiveFeed
          items={mergeFeeds(syncStore.jobs, members())}
          live={covering().length > 0}
          now={props.now}
        />
      </Show>

      <Show
        when={props.source.type === "list"}
        fallback={<PersonResult row={rows()[0]} />}
      >
        <AuthorTable rows={rows()} title="Members" />
      </Show>

      <Show when={syncStore.history.some((job) => job.sourceKey === key())}>
        <HistoryList
          jobs={syncStore.history
            .filter((job) => job.sourceKey === key())
            .slice(0, 10)}
          now={props.now}
        />
      </Show>

      <LogView
        lines={syncStore.log.filter(
          (line) =>
            line.job && sessionJobs().some((job) => job.id === line.job),
        )}
      />
    </div>
  );
}

/** A person's latest result, in full */
function PersonResult(props: { row?: AuthorRow }) {
  return (
    <Show when={props.row}>
      {(row) => (
        <Card
          title="Latest result"
          actions={
            <Show when={row().result}>
              {(r) => <StatusBadge status={r().status} />}
            </Show>
          }
        >
          <Show
            when={row().result}
            fallback={<p class="text-base-content/70">Not synced yet.</p>}
          >
            {(result) => (
              <div class="space-y-2">
                <p>
                  {formatCount(result().imported, "event")} imported ·{" "}
                  <CursorAge cursor={syncStore.state.cursors[row().pubkey]} />
                </p>
                <Show when={result().errors.length}>
                  <ul class="list-disc space-y-1 pl-5 text-sm text-error">
                    <For each={result().errors}>
                      {(error) => <li class="break-all">{error}</li>}
                    </For>
                  </ul>
                </Show>
              </div>
            )}
          </Show>
        </Card>
      )}
    </Show>
  );
}
