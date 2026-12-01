import { createMemo, createSignal, For, Show } from "solid-js";
import { npubEncode } from "applesauce-core/helpers";
import UserAvatar from "../UserAvatar";
import UserName from "../UserName";
import {
  addSources,
  relabelSource,
  removeSource,
  syncSource,
  syncStore,
} from "../../services/SyncController";
import {
  describeListPointer,
  followsAuthor,
  parseListPointer,
  shorten,
  sourceKey,
} from "../../services/SyncPointers";
import type { SourceConfig } from "../../services/SyncTypes";
import {
  CursorAge,
  formatCount,
  Icon,
  StatusBadge,
  SYNC_ICON,
} from "./SyncShared";

type Filter = "all" | "people" | "follows" | "lists";

function kindOf(source: SourceConfig): Exclude<Filter, "all"> {
  if (source.type === "pubkey") return "people";
  return followsAuthor(source) ? "follows" : "lists";
}

export default function SyncSourcesPanel() {
  const [filter, setFilter] = createSignal<Filter>("all");

  const counts = createMemo(() => {
    const counts = { all: 0, people: 0, follows: 0, lists: 0 };
    for (const source of syncStore.config.sources) {
      counts.all++;
      counts[kindOf(source)]++;
    }
    return counts;
  });
  const shown = createMemo(() =>
    syncStore.config.sources
      .filter((source) => filter() === "all" || kindOf(source) === filter())
      .sort((a, b) => {
        const order = { people: 0, follows: 1, lists: 2 };
        return (
          order[kindOf(a)] - order[kindOf(b)] ||
          (a.label ?? "").localeCompare(b.label ?? "")
        );
      }),
  );

  const FILTERS: [Filter, string][] = [
    ["all", "All"],
    ["people", "People"],
    ["follows", "Follows"],
    ["lists", "Lists"],
  ];

  return (
    <div class="space-y-6">
      <AddSources />

      <section class="card border border-base-300 bg-base-100">
        <div class="card-body gap-4 p-4 sm:p-6">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="text-base font-semibold">
              Tracked sources ({counts().all})
            </h2>
            <div role="tablist" class="tabs tabs-box">
              <For each={FILTERS}>
                {([id, label]) => (
                  <button
                    type="button"
                    role="tab"
                    class="tab"
                    classList={{ "tab-active": filter() === id }}
                    onClick={() => setFilter(id)}
                  >
                    {label} ({counts()[id]})
                  </button>
                )}
              </For>
            </div>
          </div>
          <Show
            when={shown().length}
            fallback={
              <p class="text-base-content/70">
                Nothing here yet. Add a public key, NIP-05 address, someone's
                follows, or a list above.
              </p>
            }
          >
            <ul class="divide-y divide-base-300">
              <For each={shown()}>
                {(source) => <SourceRow source={source} />}
              </For>
            </ul>
          </Show>
        </div>
      </section>
    </div>
  );
}

function AddSources() {
  const [value, setValue] = createSignal("");
  const [label, setLabel] = createSignal("");
  const [follows, setFollows] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<{ ok: boolean; text: string }>();

  const multiple = () =>
    value()
      .trim()
      .split(/[\s,]+/).length > 1;

  const submit = async () => {
    if (!value().trim() || busy()) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await addSources(value(), {
        follows: follows(),
        label: multiple() ? undefined : label().trim() || undefined,
      });
      const parts: string[] = [];
      if (result.added.length)
        parts.push(`Added ${formatCount(result.added.length, "source")}.`);
      if (result.existing.length)
        parts.push(`${result.existing.length} already tracked.`);
      for (const { input, reason } of result.invalid)
        parts.push(`${shorten(input, 24)}: ${reason}.`);
      setNotice({
        ok: result.invalid.length === 0,
        text: parts.join(" "),
      });
      if (result.invalid.length === 0) {
        setValue("");
        setLabel("");
      } else {
        // Leave only the inputs that need fixing
        setValue(result.invalid.map((entry) => entry.input).join(" "));
      }
    } catch (error) {
      setNotice({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter") void submit();
  };

  return (
    <section class="card border border-base-300 bg-base-100">
      <div class="card-body gap-4 p-4 sm:p-6">
        <div class="space-y-1">
          <h2 class="text-base font-semibold">Add sources</h2>
          <p class="text-sm text-base-content/70">
            Paste npubs, hex keys, NIP-05 addresses like{" "}
            <code>alice@example.com</code>, or naddr/nevent links to lists.
            Separate several with spaces. List members are loaded on every sync,
            so changes to the list are picked up.
          </p>
        </div>
        <label class="block space-y-2">
          <span class="font-semibold">Key, address or list</span>
          <input
            class="input w-full"
            placeholder="npub1…, name@example.com or naddr1…"
            value={value()}
            onInput={(e) => setValue(e.currentTarget.value)}
            onKeyDown={onKeyDown}
            autocomplete="off"
            spellcheck={false}
          />
        </label>
        <Show when={!multiple()}>
          <label class="block space-y-2">
            <div class="flex items-baseline justify-between gap-2">
              <span class="font-semibold">Label</span>
              <span class="text-sm text-base-content/60">Optional</span>
            </div>
            <input
              class="input w-full"
              placeholder="Defaults to their name"
              value={label()}
              onInput={(e) => setLabel(e.currentTarget.value)}
              onKeyDown={onKeyDown}
            />
          </label>
        </Show>
        <label class="flex cursor-pointer items-start gap-4">
          <div class="min-w-0 flex-1 space-y-1">
            <div class="font-semibold">Track who they follow</div>
            <div class="text-sm text-base-content/60">
              Sync everyone in each key's follow list instead of the key itself.
            </div>
          </div>
          <input
            type="checkbox"
            class="toggle mt-0.5 shrink-0"
            checked={follows()}
            onChange={(e) => setFollows(e.currentTarget.checked)}
          />
        </label>
        <div class="flex flex-wrap items-center gap-3">
          <button
            type="button"
            class="btn btn-primary"
            disabled={!value().trim() || busy()}
            onClick={() => void submit()}
          >
            <Show when={busy()}>
              <span class="loading loading-spinner" />
            </Show>
            {follows() ? "Add follows" : "Add"}
          </button>
          <Show when={notice()}>
            {(n) => (
              <span
                role="status"
                class="text-sm"
                classList={{ "text-success": n().ok, "text-error": !n().ok }}
              >
                {n().text}
              </span>
            )}
          </Show>
        </div>
      </div>
    </section>
  );
}

function SourceRow(props: { source: SourceConfig }) {
  const key = () => sourceKey(props.source);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();

  const run = async (action: () => Promise<void>) => {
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

  const rename = () => {
    const next = prompt(
      "Label for this source. Leave empty to use the name from relays.",
      props.source.label ?? "",
    );
    if (next === null) return;
    void run(() => relabelSource(key(), next));
  };

  const remove = () => {
    if (!confirm(`Stop syncing ${props.source.label ?? "this source"}?`))
      return;
    removeSource(key());
  };

  return (
    <li class="flex flex-wrap items-start gap-3 py-3">
      <Show
        when={props.source.type === "pubkey" && props.source}
        fallback={<ListDetails source={props.source} />}
      >
        {(source) => (
          <PersonDetails pubkey={source().pubkey} label={source().label} />
        )}
      </Show>
      <div class="flex shrink-0 items-center gap-1">
        <button
          type="button"
          class="btn btn-ghost btn-square"
          title="Sync now"
          aria-label="Sync this source now"
          disabled={busy() || !!syncStore.run?.running}
          onClick={() => void run(() => syncSource(key()))}
        >
          <Show when={busy()} fallback={<Icon path={SYNC_ICON} />}>
            <span class="loading loading-spinner" />
          </Show>
        </button>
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
              <button type="button" onClick={rename}>
                Edit label
              </button>
            </li>
            <li>
              <button
                type="button"
                onClick={() => void run(() => relabelSource(key()))}
              >
                Reload name from relays
              </button>
            </li>
            <li>
              <button
                type="button"
                onClick={() => void run(() => syncSource(key(), true))}
                disabled={!!syncStore.run?.running}
              >
                Full resync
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
      <Show when={error()}>
        <p class="basis-full text-sm text-error">{error()}</p>
      </Show>
    </li>
  );
}

function PersonDetails(props: { pubkey: string; label?: string }) {
  const result = () => syncStore.lastRun?.results[props.pubkey];
  return (
    <>
      <UserAvatar pubkey={props.pubkey} size="sm" />
      <div class="min-w-0 flex-1 space-y-1">
        <div class="flex flex-wrap items-center gap-2">
          <Show
            when={props.label}
            fallback={<UserName pubkey={props.pubkey} class="font-medium" />}
          >
            <span class="font-medium">{props.label}</span>
          </Show>
          <Show when={result()}>
            {(r) => <StatusBadge status={r().status} />}
          </Show>
        </div>
        <div class="truncate font-mono text-sm text-base-content/60">
          {shorten(npubEncode(props.pubkey), 24)}
        </div>
        <div class="text-sm text-base-content/70">
          <CursorAge cursor={syncStore.state.cursors[props.pubkey]} />
        </div>
      </div>
    </>
  );
}

function ListDetails(props: { source: SourceConfig }) {
  const pointer = () =>
    props.source.type === "list"
      ? parseListPointer(props.source.pointer)
      : null;
  const details = () => {
    const p = pointer();
    return p ? describeListPointer(p) : undefined;
  };
  const author = () => {
    const p = pointer();
    return p && "pubkey" in p ? p.pubkey : undefined;
  };
  const members = () => syncStore.listMembers[sourceKey(props.source)];
  const isFollows = () => !!followsAuthor(props.source);

  return (
    <>
      <Show
        when={author()}
        fallback={
          <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-base-300">
            <Icon path="M4 6h16M4 12h16M4 18h7" />
          </div>
        }
      >
        {(pubkey) => <UserAvatar pubkey={pubkey()} size="sm" />}
      </Show>
      <div class="min-w-0 flex-1 space-y-1">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-medium">
            <Show
              when={props.source.label}
              fallback={
                <Show
                  when={author()}
                  fallback={shorten(details()?.identifier ?? "List", 24)}
                >
                  {(pubkey) => (
                    <>
                      <UserName pubkey={pubkey()} /> / {details()?.identifier}
                    </>
                  )}
                </Show>
              }
            >
              {props.source.label}
            </Show>
          </span>
          <span class="badge badge-outline">
            {isFollows() ? "Follows" : "List"}
          </span>
        </div>
        <div class="text-sm text-base-content/70">
          <Show when={!isFollows()}>
            <Show when={details()?.kind !== "event"} fallback="Event list · ">
              Kind {details()?.kind} ·{" "}
              {shorten(details()?.identifier ?? "", 24)} ·{" "}
            </Show>
          </Show>
          <Show
            when={members() !== undefined}
            fallback="Members load when it syncs"
          >
            <Show
              when={members() !== null}
              fallback={<span class="text-error">Couldn't load the list</span>}
            >
              {formatCount(members()!, "member")}
            </Show>
          </Show>
        </div>
      </div>
    </>
  );
}
