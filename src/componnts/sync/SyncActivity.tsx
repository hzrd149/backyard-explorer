import {
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  type JSX,
} from "solid-js";
import type { SyncRelayStatus } from "applesauce-loaders/loaders";
import UserAvatar from "../UserAvatar";
import UserName from "../UserName";
import {
  type MediaProgress,
  type RelayProgress,
  startSync,
  syncStore,
} from "../../services/SyncController";
import { resolveSyncPubkey } from "../../services/SyncPubkeys";
import type { AuthorSyncResult } from "../../services/SyncTypes";
import {
  CursorAge,
  formatCount,
  formatDuration,
  formatRelative,
  StatusBadge,
} from "./SyncShared";

/** How many author rows are rendered before "Show more" */
const AUTHOR_PAGE = 100;

/** A clock that ticks every few seconds, for relative times */
function createNow(interval = 5_000) {
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), interval);
  onCleanup(() => clearInterval(timer));
  return now;
}

export default function SyncActivity(props: {
  onAddSources: () => void;
  onOpenSettings: () => void;
}) {
  const now = createNow();
  const run = () => syncStore.run;

  return (
    <div class="space-y-6">
      <Show when={syncStore.busyElsewhere}>
        <div role="alert" class="alert alert-warning">
          Another tab is already syncing. Try again when it finishes.
        </div>
      </Show>

      <Show
        when={run()}
        fallback={
          <Show
            when={syncStore.lastRun}
            fallback={<NoRuns onAddSources={props.onAddSources} />}
          >
            {(last) => (
              <Card title="Last sync">
                <div class="flex flex-wrap items-center gap-3">
                  <StatusBadge status={last().outcome} />
                  <span>
                    Finished {formatRelative(last().finishedAt, now())}, took{" "}
                    {formatDuration(last().finishedAt - last().startedAt)}
                    {last().full ? " (full resync)" : ""}
                  </span>
                </div>
                <Show when={last().error}>
                  <p class="text-error">{last().error}</p>
                </Show>
                <Stats
                  items={[
                    ["Events imported", last().imported.toLocaleString()],
                    ["Synced", last().counts.success.toLocaleString()],
                    ["Partial", last().counts.partial.toLocaleString()],
                    ["Failed", last().counts.failed.toLocaleString()],
                  ]}
                />
                <MediaLine media={last().media} />
              </Card>
            )}
          </Show>
        }
      >
        <CurrentRun now={now()} />
      </Show>

      <AutoSyncStatus now={now()} onOpenSettings={props.onOpenSettings} />
      <SyncOnce />

      <Show when={run()?.batches.length}>
        <Batches />
      </Show>
      <Show when={run() && Object.keys(run()!.relays).length}>
        <Relays />
      </Show>
      <Authors />
      <Log />
    </div>
  );
}

function Card(props: {
  title: string;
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

function Stats(props: { items: [string, JSX.Element][] }) {
  return (
    <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <For each={props.items}>
        {([label, value]) => (
          <div class="rounded-box bg-base-200 p-3">
            <div class="text-sm text-base-content/60">{label}</div>
            <div class="text-xl font-semibold tabular-nums">{value}</div>
          </div>
        )}
      </For>
    </div>
  );
}

function NoRuns(props: { onAddSources: () => void }) {
  return (
    <Card title="Nothing synced yet">
      <p class="text-base-content/70">
        Sync copies everything the people you track have published into your
        local relay. Add people, follow lists or other lists, then press{" "}
        <strong>Sync now</strong>.
      </p>
      <Show when={syncStore.config.sources.length === 0}>
        <div>
          <button
            type="button"
            class="btn btn-primary"
            onClick={props.onAddSources}
          >
            Add sources
          </button>
        </div>
      </Show>
    </Card>
  );
}

const PHASES = {
  resolving: "Loading lists…",
  syncing: "Syncing…",
  finishing: "Finishing media caching…",
  done: "",
};

function CurrentRun(props: { now: number }) {
  const run = () => syncStore.run!;
  const doneBatches = () =>
    run().batches.filter((batch) => batch.phase === "done").length;
  const relays = createMemo(() => Object.values(run().relays));
  const relaysDone = () =>
    relays().filter((relay) => isFinished(relay.status)).length;

  return (
    <Card
      title={run().running ? "Syncing" : "Latest sync"}
      actions={
        <Show when={!run().running && run().outcome}>
          {(outcome) => <StatusBadge status={outcome()} />}
        </Show>
      }
    >
      <Show
        when={run().running}
        fallback={
          <p>
            Finished {formatRelative(run().finishedAt ?? 0, props.now)}, took{" "}
            {formatDuration((run().finishedAt ?? 0) - run().startedAt)}
            {run().full ? " (full resync)" : ""}
          </p>
        }
      >
        <div class="space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span>
              {run().stopping ? "Stopping…" : PHASES[run().phase]}
              {run().full ? " Full resync." : ""}
            </span>
            <span class="text-sm text-base-content/60">
              Started {formatRelative(run().startedAt, props.now)}
            </span>
          </div>
          <Show
            when={run().batches.length}
            fallback={<progress class="progress w-full" />}
          >
            <progress
              class="progress progress-primary w-full"
              value={doneBatches()}
              max={run().batches.length}
              aria-label="Batches finished"
            />
          </Show>
        </div>
      </Show>
      <Show when={run().error}>
        <p class="text-error">{run().error}</p>
      </Show>
      <Stats
        items={[
          ["Authors", run().authors.toLocaleString()],
          ["Events imported", run().imported.toLocaleString()],
          [
            "Relays done",
            `${relaysDone().toLocaleString()} / ${relays().length.toLocaleString()}`,
          ],
          ["Publish failures", run().publishFailures.toLocaleString()],
        ]}
      />
      <MediaLine media={run().media} />
    </Card>
  );
}

function MediaLine(props: { media?: MediaProgress }) {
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

function AutoSyncStatus(props: { now: number; onOpenSettings: () => void }) {
  return (
    <p class="text-sm text-base-content/70">
      <Show
        when={syncStore.nextAutoSync}
        fallback={
          <>
            Automatic sync is off.{" "}
            <button type="button" class="link" onClick={props.onOpenSettings}>
              Turn it on in sync settings
            </button>
            .
          </>
        }
      >
        {(next) => (
          <>
            Syncing automatically every{" "}
            {formatCount(syncStore.config.autoSyncMinutes ?? 0, "minute")} while
            this app is open.{" "}
            <Show when={!syncStore.run?.running}>
              Next sync {formatRelative(next(), props.now)}.
            </Show>
          </>
        )}
      </Show>
    </p>
  );
}

/** Sync a key that isn't tracked, once, without storing a cursor */
function SyncOnce() {
  const [value, setValue] = createSignal("");
  const [error, setError] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);

  const submit = async () => {
    const input = value().trim();
    if (!input || busy() || syncStore.run?.running) return;
    setError(undefined);
    setBusy(true);
    try {
      const pubkey = await resolveSyncPubkey(input);
      if (!pubkey) throw new Error("Not a public key or NIP-05 identifier");
      setValue("");
      setBusy(false);
      await startSync({ pubkeys: [pubkey] });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details class="collapse collapse-arrow border border-base-300 bg-base-100">
      <summary class="collapse-title font-semibold">Sync one key once</summary>
      <div class="collapse-content space-y-3">
        <p class="text-sm text-base-content/70">
          Copies a person's whole history without tracking them. Tracked keys
          sync from where they left off.
        </p>
        <div class="flex flex-col gap-2 sm:flex-row">
          <input
            class="input w-full"
            placeholder="npub, hex key or name@example.com"
            value={value()}
            onInput={(e) => setValue(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submit();
            }}
            aria-label="Public key to sync once"
          />
          <button
            type="button"
            class="btn"
            disabled={!value().trim() || busy() || !!syncStore.run?.running}
            onClick={() => void submit()}
          >
            <Show when={busy()}>
              <span class="loading loading-spinner" />
            </Show>
            Sync once
          </button>
        </div>
        <Show when={error()}>
          <p class="text-sm text-error">{error()}</p>
        </Show>
      </div>
    </details>
  );
}

const BATCH_PHASES = {
  pending: "Waiting",
  discovering: "Finding relays",
  inventory: "Checking local relay",
  syncing: "Syncing",
  done: "Done",
};

function Batches() {
  return (
    <Card title="Batches">
      <p class="text-sm text-base-content/70">
        Authors are grouped by when they last synced, so recent ones finish
        first.
      </p>
      <ul class="divide-y divide-base-300">
        <For each={syncStore.run!.batches}>
          {(batch, index) => (
            <li class="flex flex-wrap items-center justify-between gap-2 py-2">
              <span>
                <span class="font-medium">Batch {index() + 1}</span>
                <span class="text-base-content/70">
                  {" "}
                  · {formatCount(batch.authors, "author")} ·{" "}
                  {batch.since === null
                    ? "full history"
                    : `since ${formatRelative(batch.since * 1000)}`}
                  <Show when={batch.relays !== undefined}>
                    {" "}
                    · {formatCount(batch.relays!, "relay")}
                  </Show>
                </span>
              </span>
              <span
                class="badge"
                classList={{
                  "badge-success": batch.phase === "done",
                  "badge-info":
                    batch.phase !== "done" && batch.phase !== "pending",
                }}
              >
                {BATCH_PHASES[batch.phase]}
              </span>
            </li>
          )}
        </For>
      </ul>
    </Card>
  );
}

function isFinished(status: SyncRelayStatus): boolean {
  return (
    status.state === "complete" ||
    status.state === "incomplete" ||
    status.state === "error" ||
    status.state === "skipped"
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

function Relays() {
  const rows = createMemo(() =>
    Object.values(syncStore.run!.relays).sort(
      (a, b) =>
        RELAY_ORDER[a.status.state] - RELAY_ORDER[b.status.state] ||
        b.status.count - a.status.count,
    ),
  );

  return (
    <Card title="Relays">
      <div class="overflow-x-auto">
        <table class="table">
          <thead>
            <tr>
              <th>Relay</th>
              <th>Method</th>
              <th>State</th>
              <th class="text-right">Events</th>
              <th class="text-right">Authors</th>
            </tr>
          </thead>
          <tbody>
            <For each={rows()}>{(row) => <RelayRow row={row} />}</For>
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function RelayRow(props: { row: RelayProgress }) {
  const status = () => props.row.status;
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
      <td class="text-right tabular-nums">
        {props.row.authors.toLocaleString()}
      </td>
    </tr>
  );
}

function Authors() {
  const [filter, setFilter] = createSignal<"problems" | "all">("problems");
  const [limit, setLimit] = createSignal(AUTHOR_PAGE);

  const results = createMemo<AuthorSyncResult[]>(() => {
    const current = syncStore.run?.results;
    const source =
      current && Object.keys(current).length
        ? current
        : (syncStore.lastRun?.results ?? {});
    return Object.values(source);
  });
  const problems = createMemo(() =>
    results().filter((r) => r.status === "failed" || r.status === "partial"),
  );
  const shown = createMemo(() => {
    const list = filter() === "problems" ? problems() : results();
    return [...list].sort(
      (a, b) => b.imported - a.imported || a.pubkey.localeCompare(b.pubkey),
    );
  });

  return (
    <Show when={results().length}>
      <Card
        title="Authors"
        actions={
          <div role="tablist" class="tabs tabs-box">
            <button
              type="button"
              role="tab"
              class="tab"
              classList={{ "tab-active": filter() === "problems" }}
              onClick={() => setFilter("problems")}
            >
              Problems ({problems().length})
            </button>
            <button
              type="button"
              role="tab"
              class="tab"
              classList={{ "tab-active": filter() === "all" }}
              onClick={() => setFilter("all")}
            >
              All ({results().length})
            </button>
          </div>
        }
      >
        <Show
          when={shown().length}
          fallback={
            <p class="text-base-content/70">
              No problems: every author synced.
            </p>
          }
        >
          <ul class="divide-y divide-base-300">
            <For each={shown().slice(0, limit())}>
              {(result) => <AuthorRow result={result} />}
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
    </Show>
  );
}

function AuthorRow(props: { result: AuthorSyncResult }) {
  return (
    <li class="flex items-start gap-3 py-3">
      <UserAvatar pubkey={props.result.pubkey} size="sm" />
      <div class="min-w-0 flex-1 space-y-1">
        <div class="flex flex-wrap items-center gap-2">
          <UserName pubkey={props.result.pubkey} class="font-medium" />
          <Show when={props.result.label}>
            <span class="text-sm text-base-content/60">
              via {props.result.label}
            </span>
          </Show>
        </div>
        <div class="text-sm text-base-content/70">
          {formatCount(props.result.imported, "event")} imported ·{" "}
          <CursorAge cursor={props.result.cursor} />
        </div>
        <Show when={props.result.errors.length}>
          <details class="text-sm">
            <summary class="cursor-pointer text-error">
              {props.result.errors[0]}
            </summary>
            <ul class="mt-1 list-disc space-y-1 pl-5 text-base-content/70">
              <For each={props.result.errors.slice(1)}>
                {(error) => <li class="break-all">{error}</li>}
              </For>
            </ul>
          </details>
        </Show>
      </div>
      <StatusBadge status={props.result.status} />
    </li>
  );
}

function Log() {
  return (
    <Show when={syncStore.log.length}>
      <details class="collapse collapse-arrow border border-base-300 bg-base-100">
        <summary class="collapse-title font-semibold">
          Log ({syncStore.log.length})
        </summary>
        <div class="collapse-content">
          <ol class="max-h-96 overflow-y-auto font-mono text-sm">
            <For each={syncStore.log}>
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
