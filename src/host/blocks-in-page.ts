/**
 * The Blocks editor's host in its own page: what Calliope Campus does for the
 * editor in its iframe (calliope-campus src/lib/components/editors/Blocks.svelte),
 * for the editor on its own address (blocks.calliope.cc) with the widget in the
 * same page.
 *
 * The editor's device library (scratch-vm's `CalliopeRemote`) speaks the same
 * protocol either way. Framed, it posts to its parent; on its own, it posts to
 * its own window, and so does this host: both listen on `window`, and each
 * side's messages carry a `source` the other side looks for
 * (`calliope-blocks-vm` from the editor, `calliope-host` from here).
 *
 *   editor → host   calliope.read / write / subscribe / unsubscribe
 *                   blocks.runtimeVersion, blocks.touchStatus
 *   host → editor   calliope.readResult / notify
 *                   calliope.setActive / rehandshake / onConnect / rearmInputs
 *
 * The page hands over the Blocks runtime hex directly (`loadRuntimeHex`), where
 * Campus asks the iframe for it.
 */
import { calliopeState, setBlocksRuntimeVersion } from '../state';
import { setRearmInputs } from '../connection-banner-extra';
import type { BlocksVariant } from '../blocks-runtime';
import { CalliopeRemoteHost } from './remote-host';
import { CalliopeHostSignals } from './host-signals';
import { BlocksRuntimeBanner, type BlocksBannerLabels } from './blocks-banner';
import { logBridge } from './log';

/** The `source` scratch-vm's CalliopeRemote puts on every message. */
export const BLOCKS_VM_SOURCE = 'calliope-blocks-vm';

export interface BlocksInPageHostOptions {
  /** The Blocks runtime hex the editor ships (static/microbit/blocks.hex, blocks-dal.hex). */
  loadRuntimeHex: (variant: BlocksVariant) => Promise<string>;
  /** The banner's texts; German by default. */
  labels?: BlocksBannerLabels;
  /** Shows an error the user should see (a failed transfer). */
  onError?: (message: string) => void;
  /** Let a Calliope mini 1 through (to test the DAL runtime). */
  allowMini1?: () => boolean;
}

export interface BlocksInPageHost {
  /** Whether the Blocks editor is shown (a hidden one pauses its device polling). */
  setActive(active: boolean): void;
  setLabels(labels: BlocksBannerLabels): void;
  /** Asks the program to re-arm its touch and pin inputs. */
  rearmInputs(): void;
  /** Tells the mini to reset its Blocks session (a new project was opened). */
  sendReset(): void;
  /** Transfers the Blocks runtime to the mini. */
  flashRuntime(): Promise<void>;
  dispose(): void;
}

export function startBlocksInPageHost(opts: BlocksInPageHostOptions): BlocksInPageHost {
  const origin = window.location.origin;
  const post = (message: Record<string, unknown>) => window.postMessage(message, origin);

  const remoteHost = new CalliopeRemoteHost({ post });
  const signals = new CalliopeHostSignals((signal) => post({ source: 'calliope-host', ...signal }));
  const banner = new BlocksRuntimeBanner({
    loadHex: opts.loadRuntimeHex,
    labels: opts.labels,
    onError: opts.onError,
    allowMini1: opts.allowMini1,
  });

  // The editor's device library exists once it sends its first message; a
  // signal posted before that would reach no one.
  let ready = false;
  let active = true;
  let current: Parameters<CalliopeHostSignals['update']>[0] | null = null;

  const updateSignals = () => {
    if (current) signals.update(current, { ready, active });
  };

  // The editor's runtime-version handshake is about the mini that answered it:
  // forget it when that mini drops or is flashed, so the banner re-detects.
  let lastFlashAt: number | undefined;
  const unsubscribeState = calliopeState.subscribe((s) => {
    current = s;
    const connected = s.bleStatus === 'connected' || s.usbStatus === 'connected';
    const flashed = s.lastFlashAt !== undefined && s.lastFlashAt !== lastFlashAt;
    lastFlashAt = s.lastFlashAt;
    if (!connected || flashed) {
      banner.clearHandshake();
      // Not from inside the store notification that is running.
      if (s.runtimeVersion !== undefined || s.runtimeOutdated) {
        queueMicrotask(() => setBlocksRuntimeVersion(undefined, false));
      }
    }
    if (!connected) banner.setTouchPreparing(false);
    updateSignals();
  });

  const onMessage = (event: MessageEvent) => {
    if (event.source !== window || event.origin !== origin) return;
    const data = event.data as { source?: unknown; type?: unknown } | null;
    if (!data || typeof data !== 'object' || data.source !== BLOCKS_VM_SOURCE) return;
    const type = typeof data.type === 'string' ? data.type : '';
    if (!ready) {
      ready = true;
      updateSignals();
    }
    if (type.startsWith('calliope.')) {
      logBridge('editor-in', type, { level: type === 'calliope.read' ? 'trace' : 'info', detail: data });
      remoteHost.handleMessage(data);
      return;
    }
    if (type === 'blocks.runtimeVersion') {
      const v = data as { runtimeVersion?: number; expectedVersion?: number; outdated?: boolean };
      banner.setHandshake(v);
      setBlocksRuntimeVersion(v.runtimeVersion, v.outdated === true);
      logBridge(
        'editor-in',
        `blocks.runtimeVersion v${v.runtimeVersion} (editor expects v${v.expectedVersion}, outdated=${v.outdated === true})`,
        { level: 'info' },
      );
      return;
    }
    if (type === 'blocks.touchStatus') {
      banner.setTouchPreparing((data as { preparing?: boolean }).preparing === true);
    }
  };
  window.addEventListener('message', onMessage);

  setRearmInputs('blocks', { run: () => signals.rearmInputs() });

  let disposed = false;
  return {
    setActive(next) {
      active = next;
      banner.setActive(next);
      setRearmInputs('blocks', next ? { run: () => signals.rearmInputs() } : null);
      updateSignals();
    },
    setLabels(labels) {
      banner.setLabels(labels);
    },
    rearmInputs() {
      signals.rearmInputs();
    },
    sendReset() {
      remoteHost.sendReset();
    },
    flashRuntime() {
      return banner.flashBlocks();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      window.removeEventListener('message', onMessage);
      unsubscribeState();
      remoteHost.dispose();
      signals.dispose();
      banner.dispose();
      setRearmInputs('blocks', null);
    },
  };
}
