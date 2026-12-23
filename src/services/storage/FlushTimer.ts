/**
 * Decides when queued changes are flushed: once they pause for `delayMs`, or
 * `maxDelayMs` after the first of them, whichever is sooner. After a failure
 * the flush waits for the retry, however many changes arrive meanwhile.
 */
export class FlushTimer {
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** When the oldest change since the last flush must be written */
  private deadline: number | undefined;
  /** The timer is a retry's, which new changes neither hasten nor put off */
  private retrying = false;

  private readonly run: () => void;
  private readonly delayMs: number;
  private readonly maxDelayMs: number;

  constructor(run: () => void, delayMs: number, maxDelayMs: number) {
    this.run = run;
    this.delayMs = delayMs;
    this.maxDelayMs = Math.max(delayMs, maxDelayMs);
  }

  /** Something changed: put the flush off, up to the maximum delay */
  changed(): void {
    if (this.retrying) return;
    const now = Date.now();
    this.deadline ??= now + this.maxDelayMs;
    this.schedule(Math.min(this.delayMs, Math.max(0, this.deadline - now)));
  }

  /** The flush failed: run it again after a delay */
  retry(delayMs: number): void {
    this.retrying = true;
    this.schedule(delayMs);
  }

  /** A flush is starting: forget whatever was scheduled */
  reset(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.deadline = undefined;
    this.retrying = false;
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(this.run, delay);
  }
}
