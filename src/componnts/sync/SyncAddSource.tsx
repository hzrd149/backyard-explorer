import { createSignal, Show } from "solid-js";
import { addSources } from "../../services/SyncController";
import { shorten, sourceKey } from "../../services/SyncPointers";
import { formatCount } from "./SyncShared";

/** Tracks new sources; opens the source when exactly one was added */
export default function SyncAddSource(props: {
  onAdded: (key: string) => void;
}) {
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
        if (result.added.length === 1)
          props.onAdded(sourceKey(result.added[0]));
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
          <h2 class="text-xl font-semibold">Add sources</h2>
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
