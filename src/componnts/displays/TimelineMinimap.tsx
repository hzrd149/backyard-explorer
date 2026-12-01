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
import { histogram } from "../../services/NegentropyProbe";
import { formatDateTime } from "./format";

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
const MIN_SPAN = 60;
/** Drag that rests this long jumps the feed without letting go */
const SETTLE_MS = 300;

const HOUR = 3600;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

type View = { from: number; to: number };

/** Calendar aligned ticks at the finest step that leaves room for labels */
function ticks(view: View, height: number) {
  const span = view.to - view.from;
  const steps: [number, (d: Date) => void, (d: Date) => string][] = [
    [
      HOUR,
      (d) => d.setHours(d.getHours() + 1, 0, 0, 0),
      (d) => `${d.getHours()}:00`,
    ],
    [
      DAY,
      (d) => d.setHours(24, 0, 0, 0),
      (d) =>
        d.getDate() === 1
          ? d.toLocaleDateString(undefined, { month: "short" })
          : String(d.getDate()),
    ],
    [
      MONTH,
      (d) => {
        d.setMonth(d.getMonth() + 1, 1);
        d.setHours(0, 0, 0, 0);
      },
      (d) =>
        d.getMonth() === 0
          ? String(d.getFullYear())
          : d.toLocaleDateString(undefined, { month: "short" }),
    ],
    [
      YEAR,
      (d) => {
        d.setFullYear(d.getFullYear() + 1, 0, 1);
        d.setHours(0, 0, 0, 0);
      },
      (d) => String(d.getFullYear()),
    ],
  ];
  const step =
    steps.find(([size]) => (size / span) * height >= 36) ??
    steps[steps.length - 1];
  const [size, next, label] = step;
  // Years far apart still need room between labels
  const every = Math.max(1, Math.ceil((36 * span) / height / size));

  const out: { t: number; label: string }[] = [];
  const d = new Date(view.from * 1000);
  next(d);
  for (let i = 0; d.getTime() / 1000 <= view.to && out.length < 200; i++) {
    if (i % every === 0) out.push({ t: d.getTime() / 1000, label: label(d) });
    next(d);
  }
  return out;
}

const formatCount = (n: number) =>
  n >= 10_000
    ? `${Math.round(n / 1000)}k`
    : n >= 1000
      ? `${(n / 1000).toFixed(1)}k`
      : String(Math.round(n));

/**
 * A scrubbable map of when a search's events happened, from NIP-77 negentropy
 * on the local relay. Newest at the top; the wheel zooms, shift + wheel pans,
 * and clicking or dragging restarts the feed at that time.
 */
export default function TimelineMinimap(props: TimelineMinimapProps) {
  let rail: HTMLDivElement | undefined;
  const [size, setSize] = createSignal({ width: 0, height: 0 });
  const [zoom, setZoom] = createSignal<View | null>(null);
  const [hover, setHover] = createSignal<number | null>(null);
  const [scrub, setScrub] = createSignal<number | null>(null);
  const [viewport, setViewport] = createSignal<[number, number] | null>(null);

  /** The whole map with a little room at the ends */
  const full = createMemo<View>(() => {
    const [lo, hi] = props.data.span;
    const pad = Math.max((hi - lo) * 0.01, MIN_SPAN);
    return { from: lo - pad, to: hi + pad };
  });
  const view = () => zoom() ?? full();

  const clamp = (from: number, to: number): View | null => {
    const f = full();
    const span = Math.min(Math.max(to - from, MIN_SPAN), f.to - f.from);
    if (span >= f.to - f.from) return null;
    if (from < f.from) from = f.from;
    if (from + span > f.to) from = f.to - span;
    return { from, to: from + span };
  };

  const bins = () => Math.max(1, Math.floor(size().height / ROW));
  const counts = createMemo(() =>
    histogram(props.data.buckets, view().from, view().to, bins()),
  );
  const peak = createMemo(() => Math.max(0, ...counts()));

  /** Time to y, newest at the top */
  const y = (t: number) =>
    ((view().to - t) / (view().to - view().from)) * size().height;
  const timeAt = (clientY: number) => {
    const rect = rail!.getBoundingClientRect();
    const v = view();
    const f = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    return v.to - f * (v.to - v.from);
  };
  const binOf = (t: number) =>
    Math.min(
      bins() - 1,
      Math.max(
        0,
        Math.floor(((t - view().from) / (view().to - view().from)) * bins()),
      ),
    );

  // --- Jumping ---------------------------------------------------------------

  const jump = (t: number) => {
    const [lo, hi] = props.data.span;
    // Jumping to the start of the feed's direction is the same as no jump
    const start = props.feed.ascending ? t <= lo : t >= hi;
    props.feed.jumpTo?.(start ? undefined : t);
    props.onJump();
  };
  let settle: ReturnType<typeof setTimeout> | undefined;
  const jumpSoon = (t: number) => {
    clearTimeout(settle);
    settle = setTimeout(() => jump(t), SETTLE_MS);
  };
  onCleanup(() => clearTimeout(settle));

  let dragging = false;
  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    dragging = true;
    rail!.setPointerCapture(e.pointerId);
    setScrub(timeAt(e.clientY));
  };
  const onPointerMove = (e: PointerEvent) => {
    const t = timeAt(e.clientY);
    setHover(t);
    if (dragging) {
      setScrub(t);
      jumpSoon(t);
    }
  };
  const onPointerUp = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    clearTimeout(settle);
    jump(timeAt(e.clientY));
    setScrub(null);
  };

  // --- Zooming and panning -----------------------------------------------------

  const zoomAround = (t: number, k: number) => {
    const v = view();
    setZoom(clamp(t - (t - v.from) * k, t + (v.to - t) * k));
  };
  const pan = (fraction: number) => {
    const v = view();
    const d = (v.to - v.from) * fraction;
    setZoom(clamp(v.from + d, v.to + d));
  };
  /** Zoom around the viewport band, or the middle when nothing is on screen */
  const focus = () => {
    const band = viewport();
    return band ? (band[0] + band[1]) / 2 : (view().from + view().to) / 2;
  };

  onMount(() => {
    const observer = new ResizeObserver(() =>
      setSize({ width: rail!.clientWidth, height: rail!.clientHeight }),
    );
    observer.observe(rail!);
    // Not passive, so the page doesn't scroll under the map
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.shiftKey) pan(-Math.sign(e.deltaY || e.deltaX) * 0.1);
      else zoomAround(timeAt(e.clientY), e.deltaY > 0 ? 1.25 : 0.8);
    };
    rail!.addEventListener("wheel", onWheel, { passive: false });
    onCleanup(() => {
      observer.disconnect();
      rail!.removeEventListener("wheel", onWheel);
    });
  });

  // Zoomed in further than the map's detail: ask the relay for that window
  const refined: View[] = [];
  let refineTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on(zoom, (z) => {
      clearTimeout(refineTimer);
      if (!z) return;
      const f = full();
      if (z.to - z.from > (f.to - f.from) / 8) return;
      const span = z.to - z.from;
      if (
        refined.some(
          (r) => r.from <= z.from && r.to >= z.to && r.to - r.from <= span * 4,
        )
      )
        return;
      refineTimer = setTimeout(() => {
        // A little extra on each side so short pans stay detailed
        const window = { from: z.from - span / 2, to: z.to + span / 2 };
        refined.push(window);
        props.map.refine(window.from, window.to);
      }, 500);
    }),
  );
  onCleanup(() => clearTimeout(refineTimer));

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

  // Keep what's on screen inside a zoomed map as the results scroll
  createEffect(
    on(viewport, (band) => {
      const z = zoom();
      if (!band || !z || dragging) return;
      const mid = (band[0] + band[1]) / 2;
      if (mid < z.from || mid > z.to) {
        const span = z.to - z.from;
        setZoom(clamp(mid - span / 2, mid + span / 2));
      }
    }),
  );

  // --- Keyboard ------------------------------------------------------------------

  const position = () =>
    props.anchor ??
    (props.feed.ascending ? props.data.span[0] : props.data.span[1]);
  const onKeyDown = (e: KeyboardEvent) => {
    const binSpan = (view().to - view().from) / bins();
    const move = (n: number) => {
      const t = Math.min(
        props.data.span[1],
        Math.max(props.data.span[0], (scrub() ?? position()) + n * binSpan),
      );
      setScrub(t);
      jumpSoon(t);
      clearTimeout(clearScrub);
      clearScrub = setTimeout(() => setScrub(null), SETTLE_MS + 50);
    };
    switch (e.key) {
      case "ArrowUp":
        move(1);
        break;
      case "ArrowDown":
        move(-1);
        break;
      case "PageUp":
        move(10);
        break;
      case "PageDown":
        move(-10);
        break;
      case "Home":
        props.feed.jumpTo?.(undefined);
        props.onJump();
        break;
      case "+":
      case "=":
        zoomAround(focus(), 0.5);
        break;
      case "-":
        zoomAround(focus(), 2);
        break;
      case "0":
        setZoom(null);
        break;
      default:
        return;
    }
    e.preventDefault();
  };
  let clearScrub: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(clearScrub));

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
    const t = scrub() ?? hover();
    if (t === null) return null;
    const b = binOf(t);
    const binSpan = (view().to - view().from) / bins();
    return {
      y: y(t),
      date: formatDateTime(t),
      count: counts()[b] ?? 0,
      span: binSpan,
      jumping: scrub() !== null,
    };
  };

  const ariaTime = () => formatDateTime(scrub() ?? position());

  return (
    <div class="fixed right-0 top-20 bottom-0 z-40 flex w-10 flex-col border-l border-base-300 bg-base-100/80 backdrop-blur sm:w-14">
      <div
        ref={rail}
        class="relative min-h-0 flex-1 cursor-crosshair touch-none select-none outline-none focus-visible:ring-2 ring-primary ring-inset"
        tabindex="0"
        role="slider"
        aria-label={`Timeline of about ${formatCount(props.data.total)} results`}
        aria-orientation="vertical"
        aria-valuemin={props.data.span[0]}
        aria-valuemax={props.data.span[1]}
        aria-valuenow={Math.round(scrub() ?? position())}
        aria-valuetext={ariaTime()}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          dragging = false;
          setScrub(null);
        }}
        onPointerLeave={() => setHover(null)}
        onDblClick={() => setZoom(null)}
        onKeyDown={onKeyDown}
      >
        <svg
          class="absolute inset-0 h-full w-full overflow-visible"
          viewBox={`0 0 ${size().width} ${size().height}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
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
              <div class="font-semibold">
                {t().jumping ? "Jump to " : ""}
                {t().date}
              </div>
              <div class="text-base-content/70">
                ≈{formatCount(t().count)} events within{" "}
                {t().span >= DAY
                  ? `${Math.round(t().span / DAY)} d`
                  : t().span >= HOUR
                    ? `${Math.round(t().span / HOUR)} h`
                    : `${Math.max(1, Math.round(t().span / 60))} min`}
              </div>
            </div>
          )}
        </Show>
        <Show when={props.data.loading}>
          <span class="loading loading-spinner absolute left-1/2 top-2 -translate-x-1/2 text-primary" />
        </Show>
      </div>
      <div class="hidden flex-col items-center gap-1 border-t border-base-300 py-1 sm:flex">
        <button
          class="btn btn-square btn-ghost"
          title="Zoom in (+)"
          aria-label="Zoom timeline in"
          onClick={() => zoomAround(focus(), 0.5)}
        >
          +
        </button>
        <button
          class="btn btn-square btn-ghost"
          title="Zoom out (−); double-click the map to reset"
          aria-label="Zoom timeline out"
          disabled={zoom() === null}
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
