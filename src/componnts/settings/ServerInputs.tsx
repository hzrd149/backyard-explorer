import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  from,
  on,
  Show,
  type JSX,
} from "solid-js";
import {
  normalizeServerURL,
  serverIcon$,
  serverName$,
  shortURL,
  type ServerKind,
} from "../../services/ServerInfo";
import MediaStatusBadge from "../previews/MediaStatusBadge";

const RELAY_ICON =
  "M5 12h14M5 12a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v4a2 2 0 01-2 2M5 12a2 2 0 00-2 2v4a2 2 0 002 2h14a2 2 0 002-2v-4a2 2 0 00-2-2m-2-4h.01M17 16h.01";
const SERVER_ICON =
  "M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9";

/** The server's icon, or a generic relay or globe icon when it has none */
function ServerIcon(props: { url: string; kind: ServerKind }) {
  const icon = from(serverIcon$(props.url, props.kind));
  const [failed, setFailed] = createSignal(false);
  const [image, setImage] = createSignal<HTMLImageElement>();
  createEffect(on(icon, () => setFailed(false), { defer: true }));

  return (
    <div class="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-base-200 text-base-content/60">
      <Show
        when={!failed() && icon()}
        fallback={
          <svg
            xmlns="http://www.w3.org/2000/svg"
            class="h-5 w-5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            stroke-width="2"
            aria-hidden="true"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d={props.kind === "relay" ? RELAY_ICON : SERVER_ICON}
            />
          </svg>
        }
      >
        {(src) => (
          <img
            ref={setImage}
            src={src()}
            alt=""
            class="h-full w-full rounded-full object-cover"
            loading="lazy"
            referrerpolicy="no-referrer"
            onError={() => setFailed(true)}
          />
        )}
      </Show>
      <MediaStatusBadge
        src={icon()}
        element={image()}
        failed={failed()}
        compact
      />
    </div>
  );
}

/** A relay or server: its icon and name over its URL, with optional actions */
export function ServerRow(props: {
  url: string;
  kind: ServerKind;
  /** A badge such as "Default" beside the name */
  badge?: string;
  onRemove?: () => void;
  removeLabel?: string;
}) {
  const name = from(serverName$(props.url, props.kind));

  return (
    <li class="flex items-center gap-3 px-3 py-2 sm:px-4">
      <ServerIcon url={props.url} kind={props.kind} />
      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 items-center gap-2">
          <span class="truncate font-semibold">
            {name() ?? shortURL(props.url)}
          </span>
          <Show when={props.badge}>
            <span class="badge badge-ghost shrink-0">{props.badge}</span>
          </Show>
        </div>
        <div class="truncate font-mono text-sm text-base-content/60">
          {props.url}
        </div>
      </div>
      <Show when={props.onRemove}>
        {(onRemove) => (
          <button
            type="button"
            class="btn btn-ghost btn-square shrink-0 text-error"
            onClick={() => onRemove()()}
            aria-label={`${props.removeLabel ?? "Remove"}: ${props.url}`}
            title={props.removeLabel ?? "Remove"}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              class="h-5 w-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        )}
      </Show>
    </li>
  );
}

/** Rows of servers inside a bordered list */
function ServerRows(props: { children: JSX.Element }) {
  return (
    <ul class="divide-y divide-base-300 rounded-box border border-base-300">
      {props.children}
    </ul>
  );
}

/** A URL input with a submit button; reports invalid or rejected URLs */
export function AddServerForm(props: {
  kind: ServerKind;
  placeholder: string;
  /** Accessible name for the input */
  label: string;
  buttonLabel?: string;
  /** URLs offered as completions */
  suggestions?: readonly string[];
  /** Adds the normalized URL, or returns why it can't be added */
  onAdd: (url: string) => string | void;
}) {
  const [value, setValue] = createSignal("");
  const [error, setError] = createSignal<string>();
  const listId = createUniqueId();
  const errorId = createUniqueId();

  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    if (!value().trim()) return;
    try {
      const rejected = props.onAdd(normalizeServerURL(value(), props.kind));
      if (rejected) return setError(rejected);
      setValue("");
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <form class="space-y-2" onSubmit={submit}>
      <div class="flex gap-2">
        <input
          type="text"
          inputmode="url"
          autocapitalize="off"
          autocomplete="off"
          spellcheck={false}
          class="input input-bordered min-w-0 flex-1 font-mono"
          classList={{ "input-error": !!error() }}
          placeholder={props.placeholder}
          aria-label={props.label}
          aria-invalid={!!error()}
          aria-describedby={error() ? errorId : undefined}
          list={props.suggestions ? listId : undefined}
          value={value()}
          onInput={(e) => {
            setValue(e.currentTarget.value);
            setError(undefined);
          }}
        />
        <button
          type="submit"
          class="btn btn-primary shrink-0"
          disabled={!value().trim()}
        >
          {props.buttonLabel ?? "Add"}
        </button>
      </div>
      <Show when={props.suggestions}>
        {(suggestions) => (
          <datalist id={listId}>
            <For each={suggestions()}>{(url) => <option value={url} />}</For>
          </datalist>
        )}
      </Show>
      <Show when={error()}>
        <p id={errorId} class="text-sm text-error" role="alert">
          {error()}
        </p>
      </Show>
    </form>
  );
}

/**
 * A list of relays or servers with remove buttons and a form to add more.
 * While the list is empty the defaults are used, and shown as such.
 */
export function ServerListInput(props: {
  kind: ServerKind;
  values: string[];
  onChange: (values: string[]) => void;
  defaults?: readonly string[];
  placeholder: string;
  /** Accessible name for the add input */
  label: string;
  emptyText?: string;
}) {
  const add = (url: string) => {
    if (props.values.includes(url)) return "Already in the list";
    props.onChange([...props.values, url]);
  };

  return (
    <div class="space-y-3">
      <Show
        when={props.values.length > 0}
        fallback={
          <Show
            when={props.defaults?.length}
            fallback={
              <div class="rounded-box border border-dashed border-base-300 px-4 py-6 text-center text-base-content/60">
                {props.emptyText ?? "None added yet"}
              </div>
            }
          >
            <ServerRows>
              <For each={props.defaults}>
                {(url) => (
                  <ServerRow url={url} kind={props.kind} badge="Default" />
                )}
              </For>
            </ServerRows>
          </Show>
        }
      >
        <ServerRows>
          <For each={props.values}>
            {(url) => (
              <ServerRow
                url={url}
                kind={props.kind}
                onRemove={() =>
                  props.onChange(props.values.filter((v) => v !== url))
                }
              />
            )}
          </For>
        </ServerRows>
      </Show>
      <AddServerForm
        kind={props.kind}
        placeholder={props.placeholder}
        label={props.label}
        onAdd={add}
      />
    </div>
  );
}

/**
 * A single relay or server. Shows the one in use, the default while none is
 * set, and a form to set another.
 */
export function ServerInput(props: {
  kind: ServerKind;
  value: string;
  onChange: (value: string) => void;
  defaultValue?: string;
  /** Badge for the default, "Default" unless given */
  defaultBadge?: string;
  /** Shown when there is neither a value nor a default */
  emptyText?: string;
  placeholder: string;
  /** Accessible name for the input */
  label: string;
  suggestions?: readonly string[];
}) {
  const current = () => props.value || props.defaultValue;

  return (
    <div class="space-y-3">
      <Show
        when={current()}
        keyed
        fallback={
          <div class="rounded-box border border-dashed border-base-300 px-4 py-6 text-center text-base-content/60">
            {props.emptyText ?? "Not set"}
          </div>
        }
      >
        {(url) => (
          <ServerRows>
            <ServerRow
              url={url}
              kind={props.kind}
              badge={
                props.value ? undefined : (props.defaultBadge ?? "Default")
              }
              onRemove={props.value ? () => props.onChange("") : undefined}
              removeLabel={props.defaultValue ? "Use default" : "Remove"}
            />
          </ServerRows>
        )}
      </Show>
      <AddServerForm
        kind={props.kind}
        placeholder={props.placeholder}
        label={props.label}
        buttonLabel={current() ? "Change" : "Set"}
        suggestions={props.suggestions}
        onAdd={(url) => {
          if (url === current()) return "Already in use";
          props.onChange(url);
        }}
      />
    </div>
  );
}
