import type { Filter } from "applesauce-core/helpers";
import { Observable } from "rxjs";

/**
 * A NIP-77 negentropy client that maps where a filter's events sit in time
 * without downloading them.
 *
 * Negentropy never sends per-event timestamps; they only travel in range
 * bounds. When a relay sees a fingerprint that doesn't match its own, it
 * splits that range into 16 buckets holding equal numbers of events and
 * sends a bound for each, or the bare ids once a range holds fewer than 32.
 * This client answers every range it wants to see in more detail with a
 * random fingerprint, so the relay keeps splitting it. Every round makes
 * the ranges 16 times finer, and a bucket at depth `d` holds about `1/16^d`
 * of the events, which gives a histogram of the whole result set.
 */

const PROTOCOL_VERSION = 0x61;
const ID_SIZE = 32;
const FINGERPRINT_SIZE = 16;

export const Mode = { Skip: 0, Fingerprint: 1, IdList: 2 } as const;
export type Mode = (typeof Mode)[keyof typeof Mode];

/** A position in the (created_at, id) order: a timestamp and an id prefix */
export interface Bound {
  /** Unix seconds, `Infinity` past the last event */
  ts: number;
  id: Uint8Array;
}

export const MIN_BOUND: Bound = { ts: 0, id: new Uint8Array(0) };
export const MAX_BOUND: Bound = { ts: Infinity, id: new Uint8Array(0) };

/** One range of a negentropy message, ending at `upper` */
export type MessageRange =
  | { upper: Bound; mode: typeof Mode.Skip }
  | { upper: Bound; mode: typeof Mode.Fingerprint; fingerprint: Uint8Array }
  | { upper: Bound; mode: typeof Mode.IdList; ids: Uint8Array[] };

// --- Encoding ---------------------------------------------------------------

/** Negentropy varints are base 128, most significant group first */
export function encodeVarInt(n: number): number[] {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("varint out of range");
  if (n === 0) return [0];
  const out: number[] = [];
  while (n !== 0) {
    out.push(n % 128);
    n = Math.floor(n / 128);
  }
  out.reverse();
  for (let i = 0; i < out.length - 1; i++) out[i] |= 128;
  return out;
}

class Reader {
  pos = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  get done() {
    return this.pos >= this.bytes.length;
  }
  byte() {
    if (this.pos >= this.bytes.length)
      throw new Error("negentropy message ends prematurely");
    return this.bytes[this.pos++];
  }
  take(n: number) {
    if (this.pos + n > this.bytes.length)
      throw new Error("negentropy message ends prematurely");
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  varint() {
    let n = 0;
    for (;;) {
      const b = this.byte();
      n = n * 128 + (b & 127);
      if ((b & 128) === 0) return n;
    }
  }
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2) throw new Error("odd length hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array | number[]): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** Encodes a message; timestamps are deltas from the previous bound in the same message */
export function encodeMessage(ranges: MessageRange[]): string {
  const out: number[] = [PROTOCOL_VERSION];
  let last = 0;
  for (const range of ranges) {
    const { ts, id } = range.upper;
    if (ts === Infinity) {
      out.push(0);
      last = Infinity;
    } else {
      out.push(...encodeVarInt(ts - last + 1));
      last = ts;
    }
    out.push(...encodeVarInt(id.length), ...id);
    out.push(...encodeVarInt(range.mode));
    if (range.mode === Mode.Fingerprint) out.push(...range.fingerprint);
    else if (range.mode === Mode.IdList) {
      out.push(...encodeVarInt(range.ids.length));
      for (const id of range.ids) out.push(...id);
    }
  }
  return bytesToHex(out);
}

export function decodeMessage(hex: string): MessageRange[] {
  const r = new Reader(hexToBytes(hex));
  const version = r.byte();
  if (version !== PROTOCOL_VERSION)
    throw new Error(`unsupported negentropy version 0x${version.toString(16)}`);
  const ranges: MessageRange[] = [];
  let last = 0;
  while (!r.done) {
    const delta = r.varint();
    let ts: number;
    if (delta === 0 || last === Infinity) ts = Infinity;
    else ts = last + delta - 1;
    last = ts;
    const len = r.varint();
    if (len > ID_SIZE) throw new Error("bound key too long");
    const upper = { ts, id: r.take(len).slice() };
    const mode = r.varint();
    if (mode === Mode.Skip) ranges.push({ upper, mode });
    else if (mode === Mode.Fingerprint)
      ranges.push({
        upper,
        mode,
        fingerprint: r.take(FINGERPRINT_SIZE).slice(),
      });
    else if (mode === Mode.IdList) {
      const count = r.varint();
      const ids: Uint8Array[] = [];
      for (let i = 0; i < count; i++) ids.push(r.take(ID_SIZE).slice());
      ranges.push({ upper, mode, ids });
    } else throw new Error(`unexpected negentropy mode ${mode}`);
  }
  return ranges;
}

/** Orders bounds like negentropy does: by timestamp, then id prefix bytes */
export function compareBounds(a: Bound, b: Bound): number {
  if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
  const n = Math.min(a.id.length, b.id.length);
  for (let i = 0; i < n; i++) if (a.id[i] !== b.id[i]) return a.id[i] - b.id[i];
  return a.id.length - b.id.length;
}

// --- Probing ----------------------------------------------------------------

/** A stretch of the (created_at, id) order and roughly how many events it holds */
export interface ProbeRange {
  lower: Bound;
  upper: Bound;
  /** Share of all events, `1/16` per split; exact once `ids` is known */
  weight: number;
  /** The relay sent the ids, so the range is fully known */
  ids?: string[];
}

export interface ProbeResult {
  ranges: ProbeRange[];
  /** Estimated number of events, from the ranges whose ids are known */
  total: number;
  /** No range needs more detail */
  complete: boolean;
}

/** The parts of an applesauce `Relay` the probe needs */
export interface NegentropySocket {
  multiplex(
    open: () => unknown,
    close: () => unknown,
    filter: (message: any) => boolean,
  ): Observable<any>;
  send(message: unknown): void;
}

export interface ProbeOptions {
  /** Ranges narrower than this many seconds aren't split further, default: the span / `bins` */
  resolution?: number;
  /** Time resolution as a fraction of the known span, default 2000 */
  bins?: number;
  /** Stop splitting once this many ids are known, default 200 000 */
  maxIds?: number;
  /** Most ranges to split per round, keeps messages small, default 1000 */
  maxRefines?: number;
  /** Fail when the relay doesn't answer a round in time, default 15 s */
  timeout?: number;
  /** Fingerprint source, random by default */
  random?: (n: number) => Uint8Array;
}

const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** The time span of a range, with the open ends of the first and last ranges closed up */
export function rangeTimes(range: ProbeRange): [number, number] {
  let lo = range.lower.ts;
  let hi = range.upper.ts;
  if (hi === Infinity) hi = lo;
  if (lo === 0) lo = hi;
  return [lo, hi];
}

/**
 * Estimates the total number of events: every range with ids knows its exact
 * count and the share of events it was expected to hold
 */
export function estimateTotal(ranges: ProbeRange[]): number {
  let count = 0;
  let weight = 0;
  for (const range of ranges)
    if (range.ids) {
      count += range.ids.length;
      weight += range.weight;
    }
  if (weight >= 1 - 1e-9 || weight === 0) return count;
  // Ranges whose ids came back from a relay that split a short range sit at the
  // ends; still a good enough guess until COUNT or more ids arrive
  return count / weight;
}

/**
 * Applies a relay's answer to the ranges that were sent. The answer covers the
 * whole order again: skipped stretches keep their old ranges, and each range
 * that was sent comes back split into equal buckets (or as its ids), which
 * share its weight equally.
 */
export function applyResponse(
  old: ProbeRange[],
  response: MessageRange[],
): ProbeRange[] {
  const next: ProbeRange[] = [];
  let i = 0;
  let lower = MIN_BOUND;
  // Parts of old[i] seen so far, waiting for the one that ends with it
  let pieces: ProbeRange[] = [];

  for (const r of response) {
    if (r.mode === Mode.Skip) {
      // Skips line up with the ends of ranges that were skipped
      while (i < old.length && compareBounds(old[i].upper, r.upper) <= 0)
        next.push(old[i++]);
      lower = r.upper;
      continue;
    }

    const piece: ProbeRange = {
      lower,
      upper: r.upper,
      weight: 0,
      ids: r.mode === Mode.IdList ? r.ids.map(bytesToHex) : undefined,
    };
    lower = r.upper;
    if (i >= old.length) continue;

    const end = compareBounds(r.upper, old[i].upper);
    if (end < 0) {
      pieces.push(piece);
    } else if (end === 0) {
      // The last bucket of a split range: the buckets hold equal numbers of events
      pieces.push(piece);
      for (const p of pieces) p.weight = old[i].weight / pieces.length;
      next.push(...pieces);
      pieces = [];
      i++;
    } else {
      // A relay over its frame size limit covers the rest of the order with one
      // range. It takes the weight of every range it reaches into; ids sent before
      // it in the same range are kept, uncounted
      next.push(...pieces);
      pieces = [];
      piece.weight = 0;
      while (i < old.length && compareBounds(old[i].upper, r.upper) <= 0)
        piece.weight += old[i++].weight;
      next.push(piece);
    }
  }

  next.push(...pieces);
  // Ranges after the last one the relay mentioned were skipped
  while (i < old.length) next.push(old[i++]);
  return next;
}

/** Whether a range is worth splitting again */
function wantsDetail(range: ProbeRange, resolution: number) {
  if (range.ids) return false;
  // The open ends always go down to ids, so the first and last events have a time
  if (range.lower.ts === 0 || range.upper.ts === Infinity) return true;
  return range.upper.ts - range.lower.ts > resolution;
}

/** The known span of the ranges, from the first to the last bound with a time */
export function knownSpan(ranges: ProbeRange[]): [number, number] | undefined {
  let lo = Infinity;
  let hi = -Infinity;
  for (const range of ranges) {
    const [a, b] = rangeTimes(range);
    if (a > 0 && a < lo) lo = a;
    if (b < Infinity && b > hi) hi = b;
  }
  return lo <= hi ? [lo, hi] : undefined;
}

/** Builds the next message: random fingerprints for ranges to split, skips for the rest */
export function nextMessage(
  ranges: ProbeRange[],
  opts: ProbeOptions & { random: (n: number) => Uint8Array },
): MessageRange[] | null {
  const ids = ranges.reduce((n, r) => n + (r.ids?.length ?? 0), 0);
  if (ids >= (opts.maxIds ?? 200_000)) return null;

  const span = knownSpan(ranges);
  const resolution =
    opts.resolution ?? (span ? (span[1] - span[0]) / (opts.bins ?? 2000) : 0);
  let budget = opts.maxRefines ?? 1000;

  const out: MessageRange[] = [];
  let skipping = false;
  for (const range of ranges) {
    if (budget > 0 && wantsDetail(range, resolution)) {
      if (skipping) {
        out.push({ upper: range.lower, mode: Mode.Skip });
        skipping = false;
      }
      out.push({
        upper: range.upper,
        mode: Mode.Fingerprint,
        fingerprint: opts.random(FINGERPRINT_SIZE),
      });
      budget--;
    } else skipping = true;
  }
  return out.length > 0 ? out : null;
}

const snapshot = (ranges: ProbeRange[], complete: boolean): ProbeResult => ({
  ranges,
  total: estimateTotal(ranges),
  complete,
});

/** Thrown when the relay rejects or ignores negentropy */
export class NegentropyUnsupportedError extends Error {}

/**
 * Maps a filter's events on a relay, emitting the ranges after every round
 * until they are as detailed as the options ask for. Unsubscribing closes the
 * negotiation.
 */
export function probeTimeline(
  socket: NegentropySocket,
  filter: Filter,
  opts: ProbeOptions = {},
): Observable<ProbeResult> {
  return new Observable<ProbeResult>((subscriber) => {
    const id = `map-${Math.random().toString(36).slice(2, 10)}`;
    const random = opts.random ?? randomBytes;
    const timeout = opts.timeout ?? 15_000;
    let ranges: ProbeRange[] = [
      { lower: MIN_BOUND, upper: MAX_BOUND, weight: 1 },
    ];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () =>
          subscriber.error(
            new NegentropyUnsupportedError("relay didn't answer NEG-OPEN"),
          ),
        timeout,
      );
    };

    const first = encodeMessage(nextMessage(ranges, { ...opts, random })!);
    const sub = socket
      .multiplex(
        () => ["NEG-OPEN", id, filter, first],
        () => ["NEG-CLOSE", id],
        (m) =>
          Array.isArray(m) &&
          (m[0] === "NEG-MSG" || m[0] === "NEG-ERR") &&
          m[1] === id,
      )
      .subscribe({
        next: (message: unknown[]) => {
          try {
            if (message[0] === "NEG-ERR")
              throw new NegentropyUnsupportedError(String(message[2]));
            ranges = applyResponse(ranges, decodeMessage(String(message[2])));
            const next = nextMessage(ranges, { ...opts, random });
            subscriber.next(snapshot(ranges, next === null));
            if (next === null) {
              clearTimeout(timer);
              subscriber.complete();
              return;
            }
            arm();
            socket.send(["NEG-MSG", id, encodeMessage(next)]);
          } catch (error) {
            subscriber.error(error);
          }
        },
        error: (error) => subscriber.error(error),
      });
    arm();

    return () => {
      clearTimeout(timer);
      sub.unsubscribe();
    };
  });
}

// --- Histogram --------------------------------------------------------------

/** A stretch of time and how many events it holds, ready to draw */
export interface MapBucket {
  since: number;
  until: number;
  count: number;
  /** Known when the relay sent the ids of the range */
  ids?: string[];
}

/** Turns probe ranges into buckets, scaled to `total` when it is known (NIP-45) */
export function toBuckets(result: ProbeResult, total?: number): MapBucket[] {
  const known = result.ranges.reduce((n, r) => n + (r.ids?.length ?? 0), 0);
  // Ranges without ids share whatever the known ids leave of the total
  let scale = result.total;
  if (total !== undefined && total >= known) {
    const rest = result.ranges.reduce((w, r) => w + (r.ids ? 0 : r.weight), 0);
    scale = rest > 0 ? (total - known) / rest : result.total;
  }
  return result.ranges.map((range) => {
    const [since, until] = rangeTimes(range);
    return {
      since,
      until,
      count: range.ids ? range.ids.length : range.weight * scale,
      ids: range.ids,
    };
  });
}

/**
 * Spreads the events of each bucket evenly over the bins it overlaps. Bin 0
 * starts at `from`; returns event counts per bin.
 */
export function histogram(
  buckets: MapBucket[],
  from: number,
  to: number,
  bins: number,
): number[] {
  const out = new Array<number>(Math.max(0, bins)).fill(0);
  const span = to - from;
  if (bins <= 0 || span <= 0) return out;
  const width = span / bins;
  for (const { since: lo, until: hi, count } of buckets) {
    if (count <= 0 || hi < from || lo > to) continue;
    if (hi <= lo) {
      out[Math.min(bins - 1, Math.floor((lo - from) / width))] += count;
      continue;
    }
    const density = count / (hi - lo);
    const first = Math.max(0, Math.floor((lo - from) / width));
    const last = Math.min(bins - 1, Math.floor((hi - from) / width));
    for (let b = first; b <= last; b++) {
      const a = Math.max(lo, from + b * width);
      const z = Math.min(hi, from + (b + 1) * width);
      if (z > a) out[b] += density * (z - a);
    }
  }
  return out;
}

/** Replaces the buckets inside `since`..`until` with more detailed ones, clipping those across the edges */
export function mergeDetail(
  base: MapBucket[],
  detail: MapBucket[],
  since: number,
  until: number,
): MapBucket[] {
  const out: MapBucket[] = [];
  for (const b of base) {
    if (b.until < since || b.since > until) {
      out.push(b);
      continue;
    }
    const width = b.until - b.since;
    if (width <= 0) continue;
    // Keep the parts outside the detailed window, in proportion to their length
    if (b.since < since)
      out.push({
        since: b.since,
        until: since,
        count: (b.count * (since - b.since)) / width,
      });
    if (b.until > until)
      out.push({
        since: until,
        until: b.until,
        count: (b.count * (b.until - until)) / width,
      });
  }
  out.push(...detail);
  return out.sort((a, b) => a.since - b.since);
}

// --- Chunking ---------------------------------------------------------------

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
/** Nothing on nostr is older; whatever is left below it is mapped in one last chunk */
export const NOSTR_EPOCH = 1_600_000_000;

export interface ChunkOptions extends ProbeOptions {
  /** Events to aim for per negotiation, default 20 000 */
  target?: number;
  /** Length of the first, newest chunk in seconds, default one day */
  firstSpan?: number;
  /** Rest between chunks so the relay can serve other requests, default 100 ms */
  pause?: number;
  /**
   * Looks up when events happened. Ranges at the ends of a chunk have no bound
   * on one side, so the few ids in them (under 32 each) are looked up instead
   */
  times?: (ids: string[]) => Promise<Map<string, number>>;
  now?: () => number;
}

export interface ChunkedResult {
  buckets: MapBucket[];
  /** Every chunk down to the filter's `since` is mapped */
  complete: boolean;
  /** Number of negotiations finished */
  chunks: number;
}

/**
 * Maps a filter one time window at a time, newest first, so the relay never
 * has to load every matching event for a single negotiation. Each window is
 * sized from the density of the one before it to hold about `target` events,
 * growing up to four times per step through quiet stretches.
 */
export function probeChunked(
  socket: NegentropySocket,
  filter: Filter,
  opts: ChunkOptions = {},
): Observable<ChunkedResult> {
  return new Observable<ChunkedResult>((subscriber) => {
    const now = (opts.now ?? (() => Math.floor(Date.now() / 1000)))();
    const target = opts.target ?? 20_000;
    const floor = Math.max(0, filter.since ?? 0);
    let cursor = Math.min(filter.until ?? now, now);
    let span = Math.max(1, opts.firstSpan ?? DAY);
    const done: MapBucket[] = [];
    let chunks = 0;
    let current: { unsubscribe(): void } | undefined;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const next = () => {
      if (cursor < floor) {
        subscriber.next({ buckets: done, complete: true, chunks });
        subscriber.complete();
        return;
      }
      let since = Math.max(floor, cursor - span + 1);
      if (since < NOSTR_EPOCH) since = floor;
      const until = cursor;
      let last: ProbeResult | undefined;

      current = probeTimeline(
        socket,
        { ...filter, since, until },
        opts,
      ).subscribe({
        next: (result) => {
          last = result;
          subscriber.next({
            buckets: done.concat(settled(result)),
            complete: false,
            chunks,
          });
        },
        error: (error) => subscriber.error(error),
        complete: () => {
          finish(since, until, last).then(
            () => {
              if (closed) return;
              timer = setTimeout(next, opts.pause ?? 100);
            },
            (error) => subscriber.error(error),
          );
        },
      });
    };

    /** Ranges at the open ends of a chunk, holding a few ids and only one bound */
    const isOpen = (r: ProbeRange) =>
      !!r.ids && (r.lower.ts === 0 || r.upper.ts === Infinity);

    /** Buckets without the open ends, which are added once their times are known */
    const settled = (result: ProbeResult) =>
      toBuckets({
        ...result,
        ranges: result.ranges.filter((r) => !isOpen(r)),
      }).filter((b) => b.count > 0);

    const finish = async (
      since: number,
      until: number,
      last: ProbeResult | undefined,
    ) => {
      chunks++;
      if (last) {
        done.push(...settled(last));
        const open = last.ranges.filter(isOpen);
        const ids = open.flatMap((r) => r.ids!);
        const times = ids.length && opts.times ? await opts.times(ids) : null;
        if (closed) return;
        for (const range of open)
          for (const id of range.ids!) {
            const t = times?.get(id);
            if (t !== undefined) {
              done.push({ since: t, until: t, count: 1, ids: [id] });
              continue;
            }
            // Unknown: somewhere between the bound it has and the chunk's edge
            const lo = range.lower.ts === 0 ? since : range.lower.ts;
            const hi = range.upper.ts === Infinity ? until : range.upper.ts;
            done.push({ since: lo, until: hi, count: 1, ids: [id] });
          }
      }
      // Size the next window from this one's density
      const width = until - since + 1;
      const count = last?.total ?? 0;
      span =
        count > 0
          ? Math.min(width * 4, Math.max(HOUR, (width * target) / count))
          : width * 4;
      span = Math.round(span);
      cursor = since - 1;
    };
    next();

    return () => {
      closed = true;
      clearTimeout(timer);
      current?.unsubscribe();
    };
  });
}
