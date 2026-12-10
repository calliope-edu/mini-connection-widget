/**
 * Timing logic for keeping DAPLink serial polling alive after USB faults —
 * pure, time passed in, so it runs under the Node test runner.
 *
 * Two faults seen on a Calliope mini 3 (DAPLink 0258) over WebUSB, mostly while
 * the mini is shaken:
 *
 * 1. A transfer error ("Failed to execute 'transferOut' on 'USBDevice': A
 *    transfer error has occurred") ends upstream's serial polling loop. The
 *    mini keeps sending, and DAPLink buffers its UART meanwhile; the loss is on
 *    the host side. usb.ts closes and reopens the WebUSB device right away
 *    (`DAPLINK_REOPEN_SETTLE_MS`) instead of the target-reset path's 800 ms
 *    settle plus a visible disconnect, or the ML stream's 3 s silence check.
 *
 * 2. Sometimes the DAPLink stops answering CMSIS-DAP commands entirely: a
 *    `transferIn` never resolves, upstream's polling loop hangs inside it and
 *    no error ever surfaces, until the mini is replugged. `UsbTransferWatch`
 *    notices a transfer pending longer than `DAP_REPLY_TIMEOUT_MS` (healthy
 *    replies take about a millisecond); usb.ts then tries one reopen and shows
 *    the replug hint when the DAPLink still does not answer.
 *
 * A reopen fails as soon as one of its transfers waits `DAP_REPLY_TIMEOUT_MS`
 * for a reply (a reconnect that is merely slow is left to finish), and at the
 * latest after `DAPLINK_REOPEN_TIMEOUT_MS`. `DaplinkReopenPolicy` caps the
 * reopens: a link that keeps failing gets the replug hint rather than an
 * endless reopen loop.
 */

/** Settle after a transfer error before the device is closed and reopened. */
export const DAPLINK_REOPEN_SETTLE_MS = 20;
/**
 * Before closing after a transfer error, wait at most this long for other DAP
 * users' transfers to finish: closing the device under a pending transfer can
 * leave the DAPLink not answering until it is replugged.
 */
export const DAPLINK_IDLE_WAIT_MS = 300;
/** A USB transfer pending this long means the DAPLink stopped answering. */
export const DAP_REPLY_TIMEOUT_MS = 2_000;
/** After a reopen, the DAPLink must answer DAP_Info within this (healthy: ~1 ms). */
export const DAP_RESYNC_TIMEOUT_MS = 500;
/** Upper bound for a whole close-and-reopen, however it progresses. */
export const DAPLINK_REOPEN_TIMEOUT_MS = 10_000;
/** At most this many reopens within `DAPLINK_REOPEN_WINDOW_MS`… */
export const DAPLINK_MAX_REOPENS = 5;
/** …before the link counts as broken and the user is asked to replug. */
export const DAPLINK_REOPEN_WINDOW_MS = 60_000;

/**
 * Tracks the USB transfers in flight on the DAPLink's WebUSB device. usb.ts
 * wraps the device's transfer methods and reports each start and end;
 * `stalledFor` says how long the oldest one has been waiting.
 */
export class UsbTransferWatch {
  private nextId = 1;
  private readonly pending = new Map<number, number>();

  /** A transfer started. Returns its id for `end`. */
  begin(now: number): number {
    const id = this.nextId++;
    this.pending.set(id, now);
    return id;
  }

  /** A transfer resolved or rejected. */
  end(id: number): void {
    this.pending.delete(id);
  }

  /** Forget everything in flight (the device was closed, which cancels it all). */
  clear(): void {
    this.pending.clear();
  }

  /** Number of transfers in flight. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** How long the oldest pending transfer has been waiting, 0 when none is. */
  stalledFor(now: number): number {
    let oldest = Infinity;
    for (const t of this.pending.values()) if (t < oldest) oldest = t;
    return oldest === Infinity ? 0 : Math.max(0, now - oldest);
  }

  /** True when a transfer has waited longer than `DAP_REPLY_TIMEOUT_MS`. */
  isHung(now: number): boolean {
    return this.stalledFor(now) >= DAP_REPLY_TIMEOUT_MS;
  }
}

export type DaplinkFaultAction = 'reopen' | 'replug';

/**
 * Decides, per fault, whether to close and reopen the DAPLink or to give up
 * and ask for a replug: reopen unless `DAPLINK_MAX_REOPENS` reopens already
 * happened within `DAPLINK_REOPEN_WINDOW_MS`, or the previous reopen failed —
 * a DAPLink that does not come back from a reopen stays gone until it is
 * replugged.
 */
export class DaplinkReopenPolicy {
  private reopens: number[] = [];
  private lastReopenFailed = false;

  /** A fault happened at `now`: what to do about it. */
  noteFault(now: number): DaplinkFaultAction {
    if (this.lastReopenFailed) return 'replug';
    this.reopens = this.reopens.filter((t) => now - t < DAPLINK_REOPEN_WINDOW_MS);
    if (this.reopens.length >= DAPLINK_MAX_REOPENS) return 'replug';
    this.reopens.push(now);
    return 'reopen';
  }

  /** The reopen `noteFault` asked for finished; `ok` when the DAPLink reconnected. */
  noteReopenResult(ok: boolean): void {
    this.lastReopenFailed = !ok;
  }

  /** A fresh connection (the user replugged or reconnected): start over. */
  reset(): void {
    this.reopens = [];
    this.lastReopenFailed = false;
  }
}

/**
 * Resolve `p`, or `'timeout'` after `ms`. The timer does not keep a Node
 * process alive, and `p`'s late rejection is swallowed.
 */
export function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  p.catch(() => { /* reported through the race, or too late to matter */ });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Resolve `p`, or `'timeout'` once `watch` sees a transfer without reply for
 * `DAP_REPLY_TIMEOUT_MS` (checked every `pollMs`), or after `capMs` at the
 * latest. A slow operation that keeps getting replies runs to its end.
 */
export async function whileAnswering<T>(
  p: Promise<T>,
  watch: UsbTransferWatch,
  capMs: number,
  pollMs = 100,
  now: () => number = Date.now,
): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stuck = new Promise<'timeout'>((resolve) => {
    timer = setInterval(() => { if (watch.isHung(now())) resolve('timeout'); }, pollMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await withDeadline(Promise.race([p, stuck]), capMs);
  } finally {
    clearInterval(timer);
  }
}
