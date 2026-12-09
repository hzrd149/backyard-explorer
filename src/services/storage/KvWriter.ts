import { createSignal } from "solid-js";
import { milestone } from "../Diagnostics";
import type { JsonValue, KvNamespace } from "./KvBackend";

export interface KvWriterOptions {
  /**
   * How long after the first queued change the batch is written. Changes made
   * meanwhile join the same batch, so a burst of writes is one request and a
   * steady stream of them is at most one request per interval.
   */
  delayMs?: number;
  /** Retry failed writes after this long */
  retryMs?: number;
}

/** Writes to IndexedDB can go out almost at once */
export const LOCAL_WRITE_DELAY_MS = 300;
/** Writes to a remote server are gathered for longer, to send fewer requests */
export const REMOTE_WRITE_DELAY_MS = 2_000;
const RETRY_DELAY_MS = 5_000;

/** A queued change to a key, or none */
export type PendingWrite =
  { queued: false } | { queued: true; value: JsonValue | undefined };

/**
 * Write-behind for one namespace: changes are queued per key (the last one
 * wins) and written in batches; failed writes stay queued and are retried.
 */
export class KvWriter {
  /** Keys written since the last flush; undefined marks a delete */
  private pending = new Map<string, JsonValue | undefined>();
  /** The namespace is to be cleared before the pending writes */
  private clearing = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private readonly delayMs: number;
  private readonly retryMs: number;

  private readonly pendingSignal = createSignal(0);
  private readonly errorSignal = createSignal<string | undefined>();
  /** Changes not yet written to the backend */
  readonly pendingWrites = this.pendingSignal[0];
  /** Why the last write failed, until a write succeeds */
  readonly lastError = this.errorSignal[0];

  private readonly namespace: () => Promise<KvNamespace>;
  private readonly name: string;

  constructor(
    name: string,
    namespace: () => Promise<KvNamespace>,
    options: KvWriterOptions = {},
  ) {
    this.namespace = namespace;
    this.name = name;
    this.delayMs = options.delayMs ?? LOCAL_WRITE_DELAY_MS;
    this.retryMs = options.retryMs ?? RETRY_DELAY_MS;
  }

  set(key: string, value: JsonValue): void {
    this.enqueue(key, value);
  }

  delete(key: string): void {
    this.enqueue(key, undefined);
  }

  /**
   * Queue a change behind every other one, so writes go out in the order they
   * were last made: a large value's marker is written after its parts
   */
  private enqueue(key: string, value: JsonValue | undefined): void {
    this.pending.delete(key);
    this.pending.set(key, value);
    this.changed();
  }

  /** Clear the namespace, dropping queued writes */
  clear(): void {
    this.pending.clear();
    this.clearing = true;
    this.changed();
  }

  /** Whether a clear is waiting to be written */
  isClearing(): boolean {
    return this.clearing;
  }

  /** The change queued for a key, which is newer than what the backend holds */
  queued(key: string): PendingWrite {
    return this.pending.has(key)
      ? { queued: true, value: this.pending.get(key) }
      : { queued: false };
  }

  /** Every queued change */
  queuedEntries(): [string, JsonValue | undefined][] {
    return [...this.pending.entries()];
  }

  private changed(): void {
    this.pendingSignal[1](this.pending.size + (this.clearing ? 1 : 0));
    this.schedule(this.delayMs);
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush().catch(() => {});
    }, delay);
  }

  /** Write queued changes now; rejects if the write fails (it stays queued) */
  flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const run = this.queue.catch(() => {}).then(() => this.writePending());
    this.queue = run;
    return run;
  }

  private async writePending(): Promise<void> {
    if (!this.clearing && !this.pending.size) return;
    const ns = await this.namespace();
    const clearing = this.clearing;
    const batch = this.pending;
    this.clearing = false;
    this.pending = new Map();
    try {
      if (clearing) await ns.clear();
      const sets: [string, JsonValue][] = [];
      const deletes: string[] = [];
      for (const [key, value] of batch) {
        if (value === undefined) deletes.push(key);
        else sets.push([key, value]);
      }
      if (sets.length) await ns.setMany(sets);
      if (deletes.length) await ns.deleteMany(deletes);
      this.errorSignal[1](undefined);
    } catch (error) {
      // Requeue under anything newer, unless the namespace was cleared since
      if (!this.clearing)
        for (const [key, value] of batch)
          if (!this.pending.has(key)) this.pending.set(key, value);
      this.clearing ||= clearing;
      this.errorSignal[1](
        error instanceof Error ? error.message : String(error),
      );
      this.schedule(this.retryMs);
      milestone(
        "kv",
        `${this.name} · write failed; ${this.pending.size} keys pending${this.clearing ? " plus clear" : ""}; retry scheduled`,
        "warn",
      );
      throw error;
    } finally {
      this.pendingSignal[1](this.pending.size + (this.clearing ? 1 : 0));
    }
  }
}
