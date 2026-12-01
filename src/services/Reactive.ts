import {
  type Accessor,
  createEffect,
  createSignal,
  onCleanup,
  untrack,
} from "solid-js";
import type { Observable } from "rxjs";

/**
 * Subscribes to the observable a factory returns and exposes its latest
 * value as a signal. The factory is tracked: when the signals it reads
 * change, the old subscription is dropped and a new one starts. Undefined
 * until the observable emits.
 *
 * @example const profile = use$(() => getUser(props.pubkey).profile$);
 */
export function use$<T>(
  factory: () => Observable<T> | undefined,
): Accessor<T | undefined> {
  const [value, setValue] = createSignal<T>();
  createEffect(() => {
    const source = factory();
    setValue(undefined);
    if (!source) return;
    const subscription = untrack(() =>
      source.subscribe((next) => setValue(() => next)),
    );
    onCleanup(() => subscription.unsubscribe());
  });
  return value;
}
