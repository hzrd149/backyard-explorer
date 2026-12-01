import { Show, type JSX } from "solid-js";

/** A labelled setting with an optional hint below its control */
export function Field(props: {
  label: string;
  optional?: boolean;
  hint?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <label class="block w-full min-w-0 space-y-2">
      <div class="flex items-baseline justify-between gap-2">
        <span class="font-semibold">{props.label}</span>
        <Show when={props.optional}>
          <span class="text-sm text-base-content/60">Optional</span>
        </Show>
      </div>
      {props.children}
      <Show when={props.hint}>
        <div class="text-sm text-base-content/60">{props.hint}</div>
      </Show>
    </label>
  );
}

/** An on/off setting: a toggle beside its title and description */
export function ToggleField(props: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: JSX.Element;
}) {
  return (
    <label class="flex cursor-pointer items-start gap-4">
      <div class="min-w-0 flex-1 space-y-1">
        <div class="font-semibold">{props.label}</div>
        <div class="text-sm text-base-content/60">{props.children}</div>
      </div>
      <input
        type="checkbox"
        class="toggle mt-0.5 shrink-0"
        checked={props.checked}
        onChange={(e) => props.onChange(e.currentTarget.checked)}
      />
    </label>
  );
}

/** A titled card grouping related settings within a category */
export function SettingsGroup(props: {
  title: string;
  description?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <section class="card border border-base-300 bg-base-100">
      <div class="card-body gap-5 p-4 sm:p-6">
        <div class="space-y-1">
          <h3 class="text-base font-semibold">{props.title}</h3>
          <Show when={props.description}>
            <p class="text-sm text-base-content/70">{props.description}</p>
          </Show>
        </div>
        {props.children}
      </div>
    </section>
  );
}
