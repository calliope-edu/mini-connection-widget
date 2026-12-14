/**
 * The connection widget as one prebuilt script, for editors that are not
 * Svelte apps (the Blocks editor in scratch-gui, the MicroPython editor) on
 * their own address: `pnpm build:bundle` writes dist/bundle/connection-widget.js,
 * an IIFE with Svelte, calliope-ui and the patched microbit-connection inside
 * and its styles injected by itself. The editor serves it next to its own
 * files (`connection-widget/connection-widget.js`), loads it with a script tag
 * only when it runs on its own (never inside Campus, which has the widget
 * already), and finds the API below on `window.CalliopeConnectionWidget`:
 *
 *   const w = window.CalliopeConnectionWidget;
 *   w.mount({ language: 'de' });             // button, banner, dialogs
 *   w.startBlocksHost({ loadRuntimeHex });   // Blocks: the in-page host
 *   await w.flash(hex, 'main');              // MicroPython: transfer a program
 *
 * Styles: calliope-ui's tokens (custom properties on :root, prefixed --cui-)
 * and the components' scoped styles; nothing that restyles the editor.
 */
import { mount as mountComponent, unmount } from 'svelte';
import tokensCss from '@calliope-edu/ui/tokens.css?inline';

import { initializeCalliopeConnection } from '../index';
import { calliopeState, getState, type CalliopeState } from '../state';
import { connectCalliope, disconnectAndForget } from '../connect';
import { flashCalliope, type FlashOptions } from '../flash';
import { onSerialData, sendSerialData } from '../serial';
import { setSerialConsumer } from '../mini2-serial';
import {
  setConnectionUiActive,
  setTransferProgram,
  type TransferProgram,
} from '../connection-banner-extra';
import { setConnectLabels } from '../ui/labels';
import { EN_LABELS } from '../ui/labels-en';
import { startBlocksInPageHost, type BlocksInPageHost, type BlocksInPageHostOptions } from '../host/blocks-in-page';
import {
  BLOCKS_BANNER_LABELS_DE,
  BLOCKS_BANNER_LABELS_EN,
  type BlocksBannerLabels,
} from '../host/blocks-banner';
import { pythonBoardId } from '../host/python';
import Button from './Button.svelte';
import Overlays from './Overlays.svelte';

declare const __WIDGET_BUILD__: { commit: string; builtAt: string };

export interface MountOptions {
  /** 'de' (default) or another language code; anything but German shows English. */
  language?: string;
  /**
   * Element to put the connect button in (the editor's menu bar); without
   * one the button floats at `position`.
   */
  buttonTarget?: HTMLElement | null;
  /** CSS offsets of the floating button; top right by default. */
  position?: { top?: string; right?: string; bottom?: string; left?: string };
  /** `icon` (default): the round Calliope mark; `dark`/`light`: the status pill. */
  appearance?: 'dark' | 'light' | 'icon';
  theme?: 'light' | 'dark' | 'inherit';
  panelTheme?: 'light' | 'dark' | 'inherit';
  /** The panel's power-user parts (floating window, comms log). */
  advanced?: boolean;
  /** Element to show the banner in (positioned); without one it is a toast at the top. */
  bannerContainer?: HTMLElement | null;
  /** Let the banner offer to connect while nothing is (default true). */
  offerConnection?: boolean;
}

export interface MountedWidget {
  /** Opens the connection panel (for the editor's own connection button). */
  openPanel(): void;
  unmount(): void;
}

const isGerman = (language: string | undefined) => !language || language.toLowerCase().startsWith('de');

let language: string | undefined;
let blocksHost: BlocksInPageHost | null = null;
let stylesInjected = false;
let overlaysApi: { showToast(message: string, kind?: 'info' | 'success' | 'error'): void } | null = null;

function injectStyles(): void {
  if (stylesInjected || typeof document === 'undefined') return;
  stylesInjected = true;
  const style = document.createElement('style');
  style.dataset.calliopeConnectionWidget = 'tokens';
  style.textContent = tokensCss;
  document.head.prepend(style);
}

function blocksLabels(): BlocksBannerLabels {
  return isGerman(language) ? BLOCKS_BANNER_LABELS_DE : BLOCKS_BANNER_LABELS_EN;
}

/** German (the default) or English texts for everything the widget shows. */
export function setLanguage(next: string | undefined): void {
  language = next;
  setConnectLabels(isGerman(next) ? undefined : EN_LABELS);
  blocksHost?.setLabels(blocksLabels());
}

/**
 * Puts the widget on the page: its connect button (floating or in
 * `buttonTarget`), the banner, the dialogs and toasts; starts the connection
 * layer (silent reconnect to a mini the browser already knows).
 */
export function mount(options: MountOptions = {}): MountedWidget {
  injectStyles();
  setLanguage(options.language);
  initializeCalliopeConnection();
  setConnectionUiActive(options.offerConnection !== false);

  const overlayTarget = document.createElement('div');
  overlayTarget.className = 'calliope-connection-widget';
  document.body.appendChild(overlayTarget);
  const overlays = mountComponent(Overlays, {
    target: overlayTarget,
    props: { container: options.bannerContainer ?? null },
  }) as unknown as {
    showToast(message: string, kind?: 'info' | 'success' | 'error'): void;
  };
  overlaysApi = overlays;

  let buttonTarget = options.buttonTarget ?? null;
  let ownButtonTarget = false;
  if (!buttonTarget) {
    buttonTarget = document.createElement('div');
    buttonTarget.className = 'calliope-connection-widget-button';
    document.body.appendChild(buttonTarget);
    ownButtonTarget = true;
  }
  const button = mountComponent(Button, {
    target: buttonTarget,
    props: {
      appearance: options.appearance ?? 'icon',
      theme: options.theme,
      panelTheme: options.panelTheme,
      advanced: options.advanced ?? false,
      floating: !options.buttonTarget,
      position: options.position,
    },
  }) as { openPanel(): void };

  return {
    openPanel: () => button.openPanel(),
    unmount() {
      void unmount(button);
      void unmount(overlays);
      overlaysApi = null;
      overlayTarget.remove();
      if (ownButtonTarget) buttonTarget?.remove();
    },
  };
}

/**
 * Starts the Blocks editor's host in this page (see host/blocks-in-page.ts):
 * the editor's device library (scratch-vm's CalliopeRemote) posts to its own
 * window when it is not framed, and this answers. One per page.
 */
export function startBlocksHost(
  opts: Omit<BlocksInPageHostOptions, 'labels' | 'onError'> & Partial<Pick<BlocksInPageHostOptions, 'onError'>>,
): BlocksInPageHost {
  blocksHost?.dispose();
  const host = startBlocksInPageHost({
    labels: blocksLabels(),
    onError: (message) => showToast(message, 'error'),
    ...opts,
  });
  blocksHost = host;
  const dispose = host.dispose.bind(host);
  host.dispose = () => {
    dispose();
    if (blocksHost === host) blocksHost = null;
  };
  return host;
}

/** Transfers a program (Intel HEX text) over the link the widget holds, or asks how. */
export function flash(hex: string, name = 'main', opts: FlashOptions = {}): Promise<void> {
  return flashCalliope(hex, name, undefined, opts);
}

/** A toast at the bottom right (needs `mount` first; before it, the console). */
export function showToast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
  if (overlaysApi) overlaysApi.showToast(message, kind);
  // eslint-disable-next-line no-console
  else console[kind === 'error' ? 'error' : 'info'](message);
}

export const version = typeof __WIDGET_BUILD__ === 'undefined' ? { commit: 'dev', builtAt: '' } : __WIDGET_BUILD__;

export {
  calliopeState as state,
  getState,
  connectCalliope as connect,
  disconnectAndForget as disconnect,
  onSerialData,
  sendSerialData,
  setSerialConsumer,
  setTransferProgram,
  setConnectionUiActive,
  pythonBoardId,
};
export type { CalliopeState, TransferProgram, FlashOptions, BlocksInPageHost };
