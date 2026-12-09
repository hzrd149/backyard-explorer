import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import type { FeedState, TimelineFeed } from "../../services/TimelineFeed";
import type { TimelineMap, TimelineMapState } from "../../services/TimelineMap";
import { histogram, NOSTR_EPOCH } from "../../services/NegentropyProbe";
import { tileLevel, viewData } from "../../services/MapTiles";
import { formatDateTime } from "./format";
import { SETTINGS_TIMELINE_SPAN_KEY } from "../../services/storage/Keys";
import { storageMap } from "../../services/storage/StorageManager";

interface TimelineMinimapProps {
  feed: TimelineFeed;
  map: TimelineMap;
  data: TimelineMapState;
  state: FeedState;
  /** The anchor the feed was jumped to */
  anchor?: number;
  /** Rendered events, to re-measure the viewport when the list grows */
  count: number;
  /** Called after a jump, so the results can scroll back to their top */
  onJump(): void;
  /** Turn the map off */
  onClose(): void;
}

/** Pixel height of a histogram row */
const ROW = 3;
/** Pointer travel that turns a press into a drag */
const DRAG_PX = 4;

const HOUR = 3600;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

const MIN_SPAN = HOUR;
const DEFAULT_SPAN = 30 * DAY;

type View = { from: number; to: number };

function loadSpan(): number {
  const span = Number(storageMap("settings").get(SETTINGS_TIMELINE_SPAN_KEY));
  return Number.isFinite(span) && span >= MIN_SPAN ? span : DEFAULT_SPAN;
}

type Unit = "hour" | "day" | "month" | "year";
const UNIT_LENGTH: Record<Unit, number> = {
  hour: HOUR,
  day: DAY,
  month: MONTH,
  year: YEAR,
};
/** Tick spacings from finest to coarsest: every n units */
const STEPS: [Unit, number][] = [
  ["hour", 1],
  ["hour", 3],
  ["hour", 6],
  ["hour", 12],
  ["day", 1],
  ["day", 2],
  ["day", 7],
  ["day", 14],
  ["month", 1],
  ["month", 3],
  ["month", 6],
  ["year", 1],
  ["year", 2],
  ["year", 5],
  ["year", 10],
];

/** Moves a date to the start of the next unit */
function advance(d: Date, unit: Unit) {
  if (unit === "hour") d.setHours(d.getHours() + 1, 0, 0, 0);
  else if (unit === "day") d.setHours(24, 0, 0, 0);
  else if (unit === "month") {
    d.setMonth(d.getMonth() + 1, 1);
    d.setHours(0, 0, 0, 0);
  } else {
    d.setFullYear(d.getFullYear() + 1, 0, 1);
    d.setHours(0, 0, 0, 0);
  }
}

/** Whether a unit start is on the step; days restart at each month's 1st */
function onStep(d: Date, unit: Unit, n: number) {
  if (unit === "hour") return d.getHours() % n === 0;
  if (unit === "month") return d.getMonth() % n === 0;
  if (unit === "year") return d.getFullYear() % n === 0;
  const date = d.getDate();
  const days = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  // Skip a last tick that would crowd the next month's 1st
  return (date - 1) % n === 0 && (date === 1 || date + n / 2 <= days + 1);
}

function tickLabel(d: Date, unit: Unit) {
  const month = () =>
    d.getMonth() === 0
      ? String(d.getFullYear())
      : d.toLocaleDateString(undefined, { month: "short" });
  if (unit === "year") return String(d.getFullYear());
  if (unit === "month" || d.getDate() === 1) {
    if (unit !== "hour" || d.getHours() === 0) return month();
  }
  if (unit === "hour" && d.getHours() !== 0) return `${d.getHours()}:00`;
  return `${d.toLocaleDateString(undefined, { month: "short" })} ${d.getDate()}`;
}

/** Calendar aligned ticks at the finest step that leaves room for labels */
function ticks(view: View, height: number) {
  const span = view.to - view.from;
  if (height <= 0 || span <= 0) return [];
  const [unit, n] =
    STEPS.find(([u, k]) => ((UNIT_LENGTH[u] * k) / span) * height >= 36) ??
    STEPS[STEPS.length - 1];
  const out: { t: number; label: string }[] = [];
  const d = new Date(view.from * 1000);
  advance(d, unit);
  for (let i = 0; d.getTime() / 1000 <= view.to && i < 5000; i++) {
    if (onStep(d, unit, n))
      out.push({ t: d.getTime() / 1000, label: tickLabel(d, unit) });
    advance(d, unit);
  }
  return out;
}

const formatCount = (n: number) =>
  n >= 10_000
    ? `${Math.round(n / 1000)}k`
    : n >= 1000
      ? `${(n / 1000).toFixed(1)}k`
      : String(Math.round(n));

const formatSpan = (s: number) =>
  s >= 2 * YEAR
    ? `${Math.round(s / YEAR)} y`
    : s >= 2 * MONTH
      ? `${Math.round(s / MONTH)} mo`
      : s >= 2 * DAY
        ? `${Math.round(s / DAY)} d`
        : s >= HOUR
          ? `${Math.round(s / HOUR)} h`
          : `${Math.max(1, Math.round(s / 60))} min`;

/**
 * A map of when a search's events happened, from NIP-77 negentropy on the
 * local relay. It keeps a fixed scale, newest at the top: the wheel or a drag
 * pans, ctrl + wheel or the buttons zoom, and a click restarts the feed at
 * that time. Only the time tiles in view are asked for, as they come into view.
 */
export default function TimelineMinimap(props: TimelineMinimapProps) {
  let rail: HTMLDivElement | undefined;
  const [size, setSize] = createSignal({ width: 0, height: 0 });
  const [hover, setHover] = createSignal<number | null>(null);
  const [viewport, setViewport] = createSignal<[number, number] | null>(null);

  // How far the map can pan: from the oldest the filters allow (or nostr's
  // start) to now
  const filters = props.feed.filters ?? [];
  const ceiling = () =>
    Math.min(
      Date.now() / 1000,
      Math.max(...filters.map((f) => f.until ?? Infinity)),
    ) + HOUR;
  const floor = Math.min(...filters.map((f) => f.since ?? NOSTR_EPOCH)) - HOUR;

  const clamp = (from: number, to: number): View => {
    const top = ceiling();
    const span = Math.min(Math.max(to - from, MIN_SPAN), top - floor);
    if (from + span > top) from = top - span;
    if (from < floor) from = floor;
    return { from, to: from + span };
  };

  const [view, setView] = createSignal<View>(
    clamp(ceiling() - loadSpan(), ceiling()),
  );
  const span = () => view().to - view().from;
  // Remember the zoom for the next search
  createEffect(
    on(span, (s) => storageMap("settings").set(SETTINGS_TIMELINE_SPAN_KEY, s)),
  );

  // Ask for the tiles in view once the view settles
  let requestTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    const { from, to } = view();
    clearTimeout(requestTimer);
    requestTimer = setTimeout(() => props.map.request(from, to), 120);
  });
  onCleanup(() => clearTimeout(requestTimer));

  const bins = () => Math.max(1, Math.floor(size().height / ROW));
  const data = createMemo(() => {
    void props.data.version;
    const v = view();
    return viewData(props.data.tiles, v.from, v.to, tileLevel(v.to - v.from));
  });
  const counts = createMemo(() =>
    histogram(data().buckets, view().from, view().to, bins()),
  );
  const peak = createMemo(() => Math.max(0, ...counts()));

  /** Time to y, newest at the top */
  const y = (t: number) => ((view().to - t) / span()) * size().height;
  const timeAt = (clientY: number) => {
    const rect = rail!.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    return view().to - f * span();
  };
  const binOf = (t: number) =>
    Math.min(
      bins() - 1,
      Math.max(0, Math.floor(((t - view().from) / span()) * bins())),
    );

  // --- Moving the map --------------------------------------------------------

  const pan = (seconds: number) =>
    setView(clamp(view().from + seconds, view().to + seconds));
  const zoomAround = (t: number, k: number) => {
    const v = view();
    setView(clamp(t - (t - v.from) * k, t + (v.to - t) * k));
  };
  /** Zoom around the results on screen, or the middle */
  const focus = () => {
    const band = viewport();
    return band ? (band[0] + band[1]) / 2 : (view().from + view().to) / 2;
  };

  const jump = (t: number) => {
    // Jumping to the top of the newest-first feed is the same as no jump
    const start = !props.feed.ascending && t >= Date.now() / 1000 - 60;
    props.feed.jumpTo?.(start ? undefined : t);
    props.onJump();
  };

  let press: { y: number; view: View; moved: boolean } | undefined;
  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    rail!.setPointerCapture(e.pointerId);
    press = { y: e.clientY, view: view(), moved: false };
  };
  const onPointerMove = (e: PointerEvent) => {
    setHover(timeAt(e.clientY));
    if (!press) return;
    const dy = e.clientY - press.y;
    if (Math.abs(dy) > DRAG_PX) press.moved = true;
    if (!press.moved) return;
    // The map follows the pointer: dragging down brings newer times into view
    const shift = (dy / size().height) * (press.view.to - press.view.from);
    setView(clamp(press.view.from + shift, press.view.to + shift));
  };
  const onPointerUp = (e: PointerEvent) => {
    if (press && !press.moved) jump(timeAt(e.clientY));
    press = undefined;
  };

  onMount(() => {
    const observer = new ResizeObserver(() =>
      setSize({ width: rail!.clientWidth, height: rail!.clientHeight }),
    );
    observer.observe(rail!);
    // Not passive, so the page doesn't scroll under the map
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
      // Trackpad pinches arrive as ctrl + wheel
      if (e.ctrlKey || e.metaKey)
        zoomAround(timeAt(e.clientY), Math.exp(delta / 200));
      else pan((-delta / Math.max(1, size().height)) * span());
    };
    rail!.addEventListener("wheel", onWheel, { passive: false });
    onCleanup(() => {
      observer.disconnect();
      rail!.removeEventListener("wheel", onWheel);
    });
  });

  // --- The part of the results on screen ---------------------------------------

  const measure = () => {
    const items = document.querySelectorAll<HTMLElement>("[data-created-at]");
    if (items.length === 0) return setViewport(null);
    // Results are in document order, so find the first one on screen by bisection
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (items[mid].getBoundingClientRect().bottom < 0) lo = mid + 1;
      else hi = mid;
    }
    let min = Infinity;
    let max = -Infinity;
    for (let i = lo; i < items.length && i < lo + 200; i++) {
      const rect = items[i].getBoundingClientRect();
      if (rect.top > window.innerHeight) break;
      const t = Number(items[i].dataset.createdAt);
      if (t < min) min = t;
      if (t > max) max = t;
    }
    setViewport(min <= max ? [min, max] : null);
  };
  let frame = 0;
  const schedule = () => {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
  };
  onMount(() => {
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    onCleanup(() => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    });
  });
  createEffect(on(() => props.count, schedule));

  // Keep the results on screen in view as they scroll, at the same zoom
  createEffect(
    on(viewport, (band) => {
      if (!band || press) return;
      const v = view();
      const mid = (band[0] + band[1]) / 2;
      if (mid < v.from || mid > v.to)
        setView(clamp(mid - span() / 2, mid + span() / 2));
    }),
  );

  // --- Keyboard ------------------------------------------------------------------

  const onKeyDown = (e: KeyboardEvent) => {
    switch (e.key) {
      case "ArrowUp":
        pan(span() * 0.1);
        break;
      case "ArrowDown":
        pan(-span() * 0.1);
        break;
      case "PageUp":
        pan(span() * 0.9);
        break;
      case "PageDown":
        pan(-span() * 0.9);
        break;
      case "+":
      case "=":
        zoomAround(focus(), 0.5);
        break;
      case "-":
        zoomAround(focus(), 2);
        break;
      case "Enter":
        jump((view().from + view().to) / 2);
        break;
      case "Home":
        props.feed.jumpTo?.(undefined);
        props.onJump();
        setView(clamp(ceiling() - span(), ceiling()));
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  // --- Drawing -----------------------------------------------------------------

  const rows = createMemo(() => {
    const max = peak();
    const n = bins();
    const h = size().height / n;
    const w = size().width;
    const out: { y: number; h: number; w: number; o: number }[] = [];
    if (max <= 0) return out;
    counts().forEach((c, b) => {
      if (c <= 0) return;
      // Square root keeps quiet stretches visible next to busy ones
      const f = Math.sqrt(c / max);
      out.push({
        y: (n - 1 - b) * h,
        h: Math.max(1, h - 0.5),
        w: Math.max(2, f * w),
        o: 0.35 + 0.6 * f,
      });
    });
    return out;
  });

  const band = (lo: number, hi: number) => {
    const top = y(Math.max(lo, hi));
    const bottom = y(Math.min(lo, hi));
    return { y: top, h: Math.max(2, bottom - top) };
  };
  const loaded = () => {
    const { since, until } = props.state.range;
    return until > since ? band(since, until) : null;
  };

  const tip = () => {
    const t = hover();
    if (t === null) return null;
    const pending = data().missing.some(([s, u]) => t >= s && t <= u);
    return {
      y: y(t),
      date: formatDateTime(t),
      count: counts()[binOf(t)] ?? 0,
      pending,
    };
  };

  return (
    // Starts below the search button and ends above the bottom corner, where
    // the window.nostr connect widget sits
    <div class="fixed right-0 top-28 bottom-16 z-40 lg:top-20 flex w-12 flex-col rounded-bl-box border-b border-l border-base-300 bg-base-100/80 backdrop-blur sm:w-14">
      <div
        ref={rail}
        class="relative min-h-0 flex-1 cursor-grab touch-none select-none outline-none focus-visible:ring-2 ring-primary ring-inset active:cursor-grabbing"
        tabindex="0"
        role="region"
        aria-roledescription="timeline map"
        aria-label={`Timeline map, ${formatSpan(span())} from ${formatDateTime(view().from)} to ${formatDateTime(view().to)}. Arrow keys pan, plus and minus zoom, Enter jumps to the middle`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => (press = undefined)}
        onPointerLeave={() => setHover(null)}
        onKeyDown={onKeyDown}
      >
        <svg
          class="absolute inset-0 h-full w-full overflow-visible"
          viewBox={`0 0 ${size().width} ${size().height}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {/* Stretches whose tiles haven't loaded yet */}
          <For each={data().missing}>
            {([since, until]) => {
              const b = () => band(since, until);
              return (
                <rect
                  x={0}
                  y={b().y}
                  width={size().width}
                  height={b().h}
                  class="fill-base-content animate-pulse"
                  fill-opacity={0.05}
                />
              );
            }}
          </For>
          {/* What the feed has loaded so far */}
          <Show when={loaded()}>
            {(l) => (
              <rect
                x={0}
                y={l().y}
                width={size().width}
                height={l().h}
                class="fill-base-content"
                fill-opacity={0.06}
              />
            )}
          </Show>
          <g class="fill-primary">
            <For each={rows()}>
              {(r) => (
                <rect
                  x={size().width - r.w}
                  y={r.y}
                  width={r.w}
                  height={r.h}
                  fill-opacity={r.o}
                />
              )}
            </For>
          </g>
          <For each={ticks(view(), size().height)}>
            {(tick) => (
              <g class="fill-base-content stroke-base-content">
                <line
                  x1={0}
                  x2={size().width}
                  y1={y(tick.t)}
                  y2={y(tick.t)}
                  stroke-opacity={0.15}
                />
                <text
                  x={3}
                  y={y(tick.t) - 2}
                  font-size="10"
                  fill-opacity={0.8}
                  // A halo in the background colour keeps labels readable over bars
                  class="stroke-base-100"
                  stroke-width={3}
                  stroke-opacity={0.9}
                  paint-order="stroke"
                >
                  {tick.label}
                </text>
              </g>
            )}
          </For>
          {/* The results on screen */}
          <Show when={viewport()}>
            {(v) => {
              const b = () => band(v()[0], v()[1]);
              return (
                <rect
                  x={1}
                  y={b().y}
                  width={Math.max(0, size().width - 2)}
                  height={b().h}
                  class="fill-primary stroke-primary"
                  fill-opacity={0.15}
                  stroke-width={2}
                />
              );
            }}
          </Show>
          <Show when={props.anchor !== undefined}>
            <line
              x1={0}
              x2={size().width}
              y1={y(props.anchor!)}
              y2={y(props.anchor!)}
              class="stroke-secondary"
              stroke-width={2}
              stroke-dasharray="4 2"
            />
          </Show>
          <Show when={tip()}>
            {(t) => (
              <line
                x1={0}
                x2={size().width}
                y1={t().y}
                y2={t().y}
                class="stroke-base-content"
                stroke-width={1}
              />
            )}
          </Show>
        </svg>
        <Show when={tip()}>
          {(t) => (
            <div
              class="pointer-events-none absolute right-full mr-2 -translate-y-1/2 whitespace-nowrap rounded-box bg-base-100 px-3 py-2 text-sm shadow-lg"
              style={{ top: `${t().y}px` }}
            >
              <div class="font-semibold">{t().date}</div>
              <div class="text-base-content/70">
                {t().pending
                  ? "Loading…"
                  : `≈${formatCount(t().count)} events within ${formatSpan(span() / bins())}`}
              </div>
              <div class="text-base-content/50">Click to jump here</div>
            </div>
          )}
        </Show>
        <Show when={data().loading}>
          <span class="loading loading-spinner absolute left-1/2 top-2 -translate-x-1/2 text-primary" />
        </Show>
      </div>
      <div class="flex flex-col items-center gap-1 border-t border-base-300 py-1">
        <span
          class="text-xs text-base-content/70"
          title="Time shown on the map"
        >
          {formatSpan(span())}
        </span>
        <button
          class="btn btn-square btn-ghost"
          title="Zoom in (+)"
          aria-label="Zoom timeline in"
          disabled={span() <= MIN_SPAN}
          onClick={() => zoomAround(focus(), 0.5)}
        >
          +
        </button>
        <button
          class="btn btn-square btn-ghost"
          title="Zoom out (−)"
          aria-label="Zoom timeline out"
          disabled={span() >= ceiling() - floor - 1}
          onClick={() => zoomAround(focus(), 2)}
        >
          −
        </button>
        <button
          class="btn btn-square btn-ghost"
          title="Hide the timeline map"
          aria-label="Hide timeline map"
          onClick={() => props.onClose()}
        >
          ✕
        </button>
      </div>
    </div>
  );
}
