import type { Filter } from "applesauce-core/helpers";
import { BehaviorSubject, switchMap } from "rxjs";
import type { TimelineFeed } from "./TimelineFeed";

/**
 * Wraps a feed so it can be restarted at another time, for the timeline map.
 * A jump replaces the inner feed; the wrapper's streams follow the new one, so
 * whatever renders the feed keeps its subscriptions.
 */
export function createAnchoredFeed(
  filters: Filter[],
  ascending: boolean,
  make: (anchor?: number) => TimelineFeed,
): TimelineFeed {
  const anchor$ = new BehaviorSubject<number | undefined>(undefined);
  const inner$ = new BehaviorSubject(make(undefined));
  let near: boolean | undefined;

  return {
    filters,
    ascending,
    anchor$: anchor$.asObservable(),
    events$: inner$.pipe(switchMap((feed) => feed.events$)),
    state$: inner$.pipe(switchMap((feed) => feed.state$)),
    setNearEnd: (next) => {
      near = next;
      inner$.value.setNearEnd(next);
    },
    jumpTo: (time) => {
      if (inner$.closed) return;
      const time$ = time === undefined ? undefined : Math.round(time);
      if (time$ === anchor$.value) return;
      const previous = inner$.value;
      const next = make(time$);
      if (near !== undefined) next.setNearEnd(near);
      inner$.next(next);
      previous.close();
      anchor$.next(time$);
    },
    close: () => {
      inner$.value.close();
      inner$.complete();
      anchor$.complete();
    },
  };
}
