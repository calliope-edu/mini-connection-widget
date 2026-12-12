/**
 * The host side of the editors' device protocols (`@calliope-edu/mini-connection-widget/host`):
 * what a page does for an editor whose device library is a puppet of its
 * host. Calliope Campus hosts the editors in iframes; the prebuilt widget
 * (src/bundle) hosts the Blocks editor in its own page.
 */
export { CalliopeRemoteHost } from './remote-host';
export type { CalliopeRemoteHostOptions } from './remote-host';
export { CalliopeHostSignals, POST_FLASH_HANDSHAKE_MS } from './host-signals';
export type { CalliopeHostSignal, CalliopeHostSignalInput } from './host-signals';
export {
  BlocksRuntimeBanner,
  BLOCKS_BANNER_LABELS_DE,
  BLOCKS_BANNER_LABELS_EN,
  fillLabel,
} from './blocks-banner';
export type { BlocksBannerLabels, BlocksBannerOptions } from './blocks-banner';
export { startBlocksInPageHost, BLOCKS_VM_SOURCE } from './blocks-in-page';
export type { BlocksInPageHost, BlocksInPageHostOptions } from './blocks-in-page';
export { pythonBoardId } from './python';
export { setHostLogger } from './log';
export type { HostLogger, HostLogLevel } from './log';
