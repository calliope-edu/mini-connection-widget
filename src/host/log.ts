/**
 * Diagnostics of the editor hosts (src/host). By default `info`, `warn` and
 * `error` lines go to the widget's log (the connection panel's log view,
 * mirrored to the console when that is on) and `trace` lines, the ~50 ms read
 * firehose, to `console.debug` only. A host page with a debug view of its own
 * (Calliope Campus) routes them there with `setHostLogger`.
 */
import { appendLog } from '../log';

export type HostLogLevel = 'trace' | 'info' | 'warn' | 'error';
export type HostLogger = (
  source: string,
  msg: string,
  opts: { level: HostLogLevel; detail?: unknown },
) => void;

const defaultLogger: HostLogger = (source, msg, { level }) => {
  if (level === 'trace') {
    // eslint-disable-next-line no-console
    console.debug(`[host:${source}] ${msg}`);
    return;
  }
  appendLog({ direction: level === 'info' ? 'info' : 'error', text: `[${source}] ${msg}` });
};

let logger: HostLogger = defaultLogger;

/** Routes the hosts' diagnostics elsewhere; no argument restores the default. */
export function setHostLogger(next?: HostLogger): void {
  logger = next ?? defaultLogger;
}

export function logBridge(
  source: string,
  msg: string,
  opts: { level?: HostLogLevel; detail?: unknown } = {},
): void {
  try {
    logger(source, msg, { level: opts.level ?? 'trace', detail: opts.detail });
  } catch {
    /* a logger must never break the host */
  }
}
