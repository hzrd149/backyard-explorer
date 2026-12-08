import { createMemo, createSignal, For, Show } from "solid-js";
import {
  isSyncing,
  runningJob,
  startSync,
  stopSync,
  syncStore,
} from "../../services/SyncController";
import { resolveSyncPubkey } from "../../services/SyncPubkeys";
import {
  Card,
  HistoryList,
  JobCard,
  LiveFeed,
  LogView,
  mergeFeeds,
  Stats,
} from "./SyncPanels";
import {
  formatCount,
  formatRelative,
  Icon,
  sourcePubkeys,
  SYNC_ICON,
} from "./SyncShared";

/** Everything at once: totals, running jobs, the live feed and history */
export default function SyncOverview(props: {
  now: number;
  openSource: (key: string) => void;
  openAdd: () => void;
  openSettings: () => void;
}) {
  const running = () => syncStore.jobs.filter((job) => job.running);
  const tracked = createMemo(() => {
    const pubkeys = new Set<string>();
    for (const source of syncStore.config.sources)
      for (const pubkey of sourcePubkeys(source)) pubkeys.add(pubkey);
    return pubkeys;
  });
  const totals = createMemo(() => {
    let upToDate = 0;
    let problems = 0;
    let never = 0;
    for (const pubkey of tracked()) {
      const status = syncStore.authorResults[pubkey]?.status;
      if (status === "success") upToDate++;
      else if (status === "partial" || status === "failed") problems++;
      if (!syncStore.state.cursors[pubkey]) never++;
    }
    return { upToDate, problems, never };
  });
  const lastAll = () => syncStore.history.find((job) => job.scope === "all");

  return (
    <div class="space-y-6">
      <div class="flex flex-wrap items-center gap-3">
        <div class="min-w-0 flex-1">
          <h2 class="text-xl font-semibold">Overview</h2>
          <p class="text-sm text-base-content/70">
            Copies everything your sources publish into your local relay.
          </p>
        </div>
        <Show when={running().length > 1}>
          <button
            type="button"
            class="btn btn-outline btn-error"
            onClick={() => stopSync()}
          >
            Stop all
          </button>
        </Show>
        <Show
          when={runningJob()}
          fallback={
            <button
              type="button"
              class="btn btn-primary"
              disabled={syncStore.config.sources.length === 0}
              onClick={() => void startSync()}
            >
              <Icon path={SYNC_ICON} />
              Sync all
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
              {job().stopping ? "Stopping…" : "Stop syncing all"}
            </button>
          )}
        </Show>
      </div>

      <Show when={syncStore.busyElsewhere}>
        <div role="alert" class="alert alert-warning">
          Another tab is already syncing. Try again when it finishes.
        </div>
      </Show>

      <Show
        when={syncStore.config.sources.length}
        fallback={
          <Card title="Nothing to sync yet">
            <p class="text-base-content/70">
              Add people, follow lists or other lists, then sync them. Each
              source gets its own page here with its stats, and you can sync
              several at once.
            </p>
            <div>
              <button
                type="button"
                class="btn btn-primary"
                onClick={props.openAdd}
              >
                Add a source
              </button>
            </div>
          </Card>
        }
      >
        <Stats
          items={[
            ["Sources", syncStore.config.sources.length.toLocaleString()],
            ["Authors", tracked().size.toLocaleString()],
            ["Up to date", totals().upToDate.toLocaleString()],
            [
              "Problems",
              <span classList={{ "text-warning": totals().problems > 0 }}>
                {totals().problems.toLocaleString()}
              </span>,
            ],
            ["Not synced yet", totals().never.toLocaleString()],
            [
              "Last full sync",
              <Show when={lastAll()} fallback="Never">
                {(job) => (
                  <span
                    class="text-base"
                    title={new Date(job().finishedAt).toLocaleString()}
                  >
                    {formatRelative(job().finishedAt, props.now)}
                  </span>
                )}
              </Show>,
            ],
          ]}
        />
      </Show>

      <AutoSyncStatus now={props.now} onOpenSettings={props.openSettings} />

      <Show when={running().length}>
        <Card title={`Running (${running().length})`}>
          <div class="grid gap-3 2xl:grid-cols-2">
            <For each={running()}>
              {(job) => (
                <JobCard job={job} now={props.now} onOpen={props.openSource} />
              )}
            </For>
          </div>
        </Card>
      </Show>

      <Show when={syncStore.jobs.length}>
        <LiveFeed
          items={mergeFeeds(syncStore.jobs)}
          live={isSyncing()}
          now={props.now}
        />
      </Show>

      <Show when={syncStore.history.length}>
        <HistoryList
          jobs={syncStore.history.slice(0, 10)}
          now={props.now}
          titles
          onOpen={props.openSource}
        />
      </Show>

      <SyncOnce />
      <LogView lines={syncStore.log} />
    </div>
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
            Syncing everything automatically every{" "}
            {formatCount(syncStore.config.autoSyncMinutes ?? 0, "minute")} while
            this app is open.{" "}
            <Show when={!runningJob()}>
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
    if (!input || busy()) return;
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
          Copies a person's whole history without tracking them. It runs
          alongside any other syncs.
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
            disabled={!value().trim() || busy()}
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
