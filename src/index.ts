/**
 * @calliope-edu/calliope-connection — staged-locally entry point.
 *
 * Vanilla TypeScript wrapper around `@microbit/microbit-connection` that
 * orchestrates the higher-level Calliope lifecycle: simultaneous USB+BLE
 * tracking, smart picker resets, USB-first flash routing (USB > BLE > USB-
 * plug prompt), forever-running reconnect daemon, and a Svelte-compatible
 * store so any UI framework can subscribe.
 *
 * No framework dependency, no Svelte imports — when this directory moves
 * into its own repo nothing here needs to change.
 *
 * Future native-proxy mode: a wrapping native app (iOS/Android/desktop) will
 * own BLE + USB + flashing, and this package can swap in a thin proxy that
 * mutates the same `calliopeState` and dispatches the same `connectCalliope`/
 * `flashCalliope` actions over a postMessage bridge. The public API surface
 * stays identical so consumers don't need to know which backend is active.
 */

import { connectCalliope } from './connect';
import { initJlinkUsbWatch, registerSerialDataListener } from './usb';
import { addBleRawSubscriber, refreshPairedBleStatus } from './ble';
import { attachCommsFeeds, pushRx } from './comms';
import { installReconnectDaemon, triggerReconnectEvaluation } from './reconnect-daemon';
import { isNativeMode, installNativeApi, addNativeSerialListener } from './native-bridge';
import { installNativeReconnectDaemon } from './native-mode';

// ---- Public API ------------------------------------------------------------

export type {
  CalliopeState,
  CalliopeStatus,
  CalliopeTransport,
  CalliopeFlashPhase,
} from './state';
export type { CalliopeVersion } from './helpers';
export type { CalliopeLogEntry } from './log';
export type { UsbPlugRequest } from './usb-plug';
export type { UsbRecoveryRung } from './usb-recovery';
export type { ConnectionView, TransportView } from './connection-view';
export type { BannerExtra, BannerExtraAction } from './connection-banner-extra';
export type { ConnectionChoice, ConnectionChoiceRequest } from './connection-choice';
export type { Readable, Writable, Subscriber, Unsubscriber } from './store';

export { calliopeState, setBlocksRuntimeVersion } from './state';
export { calliopeLog, clearCalliopeLog } from './log';
export { calliopeUsbPlugRequest } from './usb-plug';
export {
  calliopeUsbRecovery,
  armUsbRecovery,
  confirmReplug,
  clearUsbRecovery,
  reloadForUsbReconnect,
  consumeUsbReconnectAfterReload,
  USB_RECONNECT_AFTER_RELOAD_KEY,
} from './usb-recovery';
export { deriveConnectionView, statusLabel, isIndeterminateFlash } from './connection-view';
export {
  connectionBannerExtra,
  setBannerExtra,
  connectionUiActive,
  setConnectionUiActive,
  connectionBannerContainer,
  setBannerContainer,
  connectionTransferProgram,
  setTransferProgram,
  connectionRearmInputs,
  setRearmInputs,
} from './connection-banner-extra';
export type { TransferProgram, RearmInputs } from './connection-banner-extra';
export { calliopeBleOfflineInfo, dismissBleOfflineInfo, showBleOfflineInfo } from './ble-offline-info';
export { calliopeConnectionChoiceRequest } from './connection-choice';
// Mini 2 (J-Link) affordances: the "USB flash failed → retry/download" modal
// request, the "add the CDC serial link?" offer + the host-declared serial
// interest that triggers it, and the direct "add serial now" action (must be
// called from a user gesture — Web Serial requestPort requires one).
export { mini2FlashFallbackRequest } from './mini2-flash-fallback';
export type { Mini2FlashChoice, Mini2FlashFallbackRequest } from './mini2-flash-fallback';
export { mini2SerialOfferRequest, serialConsumer, setSerialConsumer } from './mini2-serial';
export type { Mini2SerialOfferRequest } from './mini2-serial';
export { connectJLinkSerial } from './web-serial';
export type { JlinkSerialOutcome } from './web-serial';
// Mini 1/2 disambiguation: the flash dispatcher's RAM-fit gate asks via this
// request before BLE-flashing a 32 KB hex to a device that could be either.
export { mini12VersionAskRequest } from './mini12-version-ask';
export type { Mini12VersionAnswer, Mini12VersionAskRequest } from './mini12-version-ask';

export { connectCalliope, disconnectAndForget } from './connect';
// Dev mode: a simulated Calliope mini 3 on USB in place of a real one
// (simulated-mini.ts). <ConnectButton advanced> offers it in its panel; these
// drive it from a host's own dev tools or tests.
export { setSimulatedMiniOn } from './connect';
export {
  simulatedMini,
  isSimulatedMiniActive,
  setSimulatedUsb,
  setSimulatedProgram,
  setSimulatedMotion,
  pressSimulatedButton,
} from './simulated-mini';
export type {
  SimulatedMiniState,
  SimulatedProgram,
  SimulatedMotion,
  SimulatedButton,
} from './simulated-mini';
export { flashCalliope } from './flash';
// BLE-as-flash-transport policy. BLE *comms* is always available; this only
// gates the flash path + the connection-choice modal's Bluetooth option.
export { setBleFlashEnabled, isBleFlashEnabled } from './ble-flash-policy';
// Dev-mode escape hatch: drop all USB flash-picker filters (every device shows).
export { setUsbPickerAllDevices } from './usb';
export {
  sendSerialLine,
  onSerialLine,
  sendSerialData,
  onSerialData,
} from './serial';
export { getConnectedBleDevice } from './ble';
export { getRunningProgramType } from './program-type';
export type { CalliopeProgramType, CalliopeProgramInfo } from './program-type';
// The ml-trainer's ML data program over USB (programType 'ml-data'): its
// MOTION (50 per second) and BUTTON frames, one by one, for hosts that relay
// them to the trainer.
export { onMlDataFrame, isMlDataRunning, getMlDataInfo } from './ml-usb';
export {
  ML_CHANNEL,
  ML_PROGRAM_ID,
  isMlChannel,
  parseMlInfo,
  parseMlMotion,
  parseMlButton,
} from './ml-frame';
export type { MlDataInfo, MlMotion, MlButton } from './ml-frame';
export { inspectHex, detectHexRamClass } from './hex-inspect';
export type { HexFlavor, HexInspection, HexRamClass } from './hex-inspect';
// Save a hex to the user's downloads folder. The widget's own "Download .hex"
// choice and the mini 2 flash fallback use it; exported because hosts need the
// same download for MakeCode's "Als Datei herunterladen" action, which pxt
// leaves to the host under controller=2. Don't hand-roll it — revoking the
// object URL synchronously after click() races the browser and can cancel the
// download.
export { downloadHexFile } from './helpers';
export {
  classifyBleSession,
  classifyBleSessionFromDevice,
  SERVICE_UUIDS,
} from './ble-state';
export type { BleSessionKind, BleSessionClassification } from './ble-state';
export {
  BLOCKS_SFD,
  BLOCKS_REQ,
  BLOCKS_RES,
  BLOCKS_SERVICE_UUID,
  BlocksFrameParser,
  buildBlocksFrame,
  characteristicToChannel,
  sendBlocksFrameOverUsb,
  onBlocksFrameFromUsb,
} from './blocks-protocol';
export type { BlocksFrame } from './blocks-protocol';
export { ensureBlocksRuntime } from './blocks-runtime';
export type {
  EnsureBlocksRuntimeOptions,
  EnsureBlocksRuntimeResult,
} from './blocks-runtime';
// Jacdac frame transport (MakeCode pxt-jacdac bridge, Layer 2): moves raw
// Jacdac frames to/from the device over the held DAPLink CMSIS-DAP session.
// The campus MakeCode host relays these between the editor's Jacdac sim and
// the device. sendJacdacFrame/onJacdacFrame are what calliope-campus's
// jacdacTransport feature-detects.
export {
  sendJacdacFrame,
  onJacdacFrame,
  isJacdacAvailable,
  startJacdacExchange,
  stopJacdacExchange,
} from './jacdac';
export {
  JacdacMailbox,
  findExchange,
  JacdacInvalidMemoryError,
} from './jacdac-mailbox';
export type { JacdacMemIO } from './jacdac-mailbox';

// Blocks-over-CMSIS-DAP transport (codal/mini-3): the fast, reliable USB path
// for the Blocks runtime, replacing the legacy UART serial transport. Same RAM-
// mailbox mechanics as Jacdac, distinct magic, Blocks framing. calliope-campus's
// calliopeRemoteHost uses send/onBlocksDapFrame as the USB transport on mini 3.
export {
  sendBlocksDapFrame,
  onBlocksDapFrame,
  isBlocksDapAvailable,
  stopBlocksDapExchange,
  pauseBlocksDapExchange,
  resumeBlocksDapExchange,
} from './blocks-dap';
export {
  BlocksMailbox,
  findBlocksExchange,
} from './blocks-mailbox';
export type { BlocksMemIO } from './blocks-mailbox';

// IoT line transport over CMSIS-DAP (codal/mini-3): the device↔campus data
// channel that replaces the SERIAL link for programs whose UART belongs to a
// WLAN module. Same RAM-mailbox mechanics as Jacdac/Blocks, distinct magic, and
// one latin1 `IOT1:` text line per slot instead of a binary frame — so
// sendIotLine/onIotLine are drop-in siblings of sendSerialLine/onSerialLine.
// USB only; BLE keeps using serial. calliope-campus's iot/serialRelay consumes
// these.
export {
  sendIotLine,
  onIotLine,
  isIotAvailable,
  isIotProgramDetected,
  startIotExchange,
  stopIotExchange,
  pauseIotExchange,
  resumeIotExchange,
  kickIotRescan,
  reinitIotAfterFlash,
} from './iot-dap';
export {
  IotMailbox,
  findIotExchange,
  detectIotScanFloor,
  iotLineFits,
  IOT_MAGIC0,
  IOT_MAGIC1,
  IOT_INBOUND_MAX,
  IOT_SEND_MAX,
  IOT_SCAN_FLOOR_SOFTDEVICE,
  IOT_SCAN_FLOOR_BARE,
} from './iot-mailbox';
export type { IotMemIO } from './iot-mailbox';

// The one RAM sweep every mailbox channel shares: each 1 KB block is read once
// and matched against ALL registered magic pairs, so a third channel costs no
// extra USB transfer (three pairs 1069 ms vs one pair 1062 ms) instead of
// another second of blind time on connect.
export {
  findExchangeByMagic,
  registerExchangeSignature,
  forgetExchangeSightings,
  DEFAULT_MEM_START,
} from './ram-scan';
export type { RamScanIO, ExchangeSignature } from './ram-scan';

// Single-owner arbiter for the shared CMSIS-DAP bus. The host sets the owner to
// the active editor so the Jacdac (MakeCode) and Blocks-DAP exchange loops never
// run concurrently — concurrent ArmDebug block reads cross + corrupt each other.
export { setDapOwner, getDapOwner, onDapOwnerChange } from './dap-arbiter';
export type { DapOwner } from './dap-arbiter';

// ---- UI (Svelte 5) --------------------------------------------------------
// Components are framework-coupled; consumers need Svelte 5. Apps that don't
// use Svelte just don't import from `./ui` and stay vanilla-only.

export { default as ConnectButton } from './ui/ConnectButton.svelte';
export { default as ConnectionPanel } from './ui/ConnectionPanel.svelte';
export { default as CommsPanel } from './ui/CommsPanel.svelte';
export { default as UsbPlugRequestModal } from './ui/UsbPlugRequestModal.svelte';
export { default as ConnectionBanner } from './ui/ConnectionBanner.svelte';
export { default as ConnectionChoiceModal } from './ui/ConnectionChoiceModal.svelte';
export { default as Mini2FlashFallbackModal } from './ui/Mini2FlashFallbackModal.svelte';
export { default as Mini2SerialOfferModal } from './ui/Mini2SerialOfferModal.svelte';
export { default as Mini12VersionModal } from './ui/Mini12VersionModal.svelte';
export { default as BleOfflineModal } from './ui/BleOfflineModal.svelte';
export { default as MiniNamePattern } from './ui/MiniNamePattern.svelte';
export { default as PatternPad } from './ui/PatternPad.svelte';
export { default as SimulatedMiniPanel } from './ui/SimulatedMiniPanel.svelte';

export {
  commsEntries,
  commsPaused,
  clearComms,
  setCommsPaused,
  resetCommsParser,
  pushProxy,
} from './comms';
export type { CommsEntry, CommsDirection, CommsTransport } from './comms';
export { LogParser } from './log-parser';
export type { Parsed, ParsedHeader, ParsedRow, ParsedSeparator } from './log-parser';
export { extractFriendlyName, friendlyNameToPattern, patternToFriendlyName, friendlyNameFromDeviceId } from './friendly-name';
// Mini 2 (J-Link) USB guidance primitives — hosts that learn a connected
// device's USB vendor id can swap a confusing CMSIS-DAP failure for the
// download+drag hint (a `ConnectionError`, worded through the labels). Full WebUSB J-Link routing stays in segger-jlink.ts.
export { SEGGER_JLINK_VENDOR_ID, usbHintForVendorId } from './connection-errors';
export type { ConnectionError, ConnectionErrorCode } from './connection-errors';
// UI labels (German defaults, `EN_LABELS` the complete English set).
// `setConnectLabels` reaches every component in src/ui, the host-mounted
// banner and modals included — see README "Labels".
export {
  DEFAULT_LABELS,
  mergeLabels,
  setConnectLabels,
  connectLabels,
  labelParts,
  CONNECTION_ERROR_LABELS,
  connectionErrorText,
} from './ui/labels';
export { EN_LABELS } from './ui/labels-en';
export type { ConnectLabels, LabelPart } from './ui/labels';

// ---- Native-proxy bridge --------------------------------------------------
// Detection + GATT/serial proxy helpers for iOS/Android hosts that inject
// a JS bridge. In web mode `isNativeMode()` is `false` and the helpers
// reject — consumers should branch on `isNativeMode()` themselves.
export { isNativeMode } from './native-bridge';
export {
  nativeGattRead,
  nativeGattWrite,
  nativeGattSubscribe,
} from './native-mode';

// ---- J-Link (mini v2) USB transport --------------------------------------
// Standalone WebUSB path for Calliope mini v2, whose interface chip runs
// SEGGER J-Link OB firmware (VID 0x1366) instead of DAPLink. Bypasses
// upstream `@microbit/microbit-connection` (which only knows CMSIS-DAP)
// and talks J-Link's native MSD-image-programming command set directly.
// Caller must invoke `requestAndFlashJLink` from a user gesture; the
// widget's standard `flashCalliope()` dispatcher doesn't auto-route to
// this path because the WebUSB device selector is exclusive to one
// VID/PID set at a time.
export {
  requestAndFlashJLink,
  flashViaJLinkMsdImage,
  SeggerBulkTransport,
  SEGGER_VENDOR_ID,
  SEGGER_USB_FILTERS,
} from './segger-jlink';
export type { JlinkFlashOptions } from './segger-jlink';

// ---- Initialization --------------------------------------------------------

/**
 * Wire up module side-effects: refresh the "browser remembers a permitted
 * BLE device" hint and arm the reconnect daemon that will keep both
 * transports alive throughout the session. Call once in the host app's
 * bootstrap.
 *
 * Idempotent — calling more than once is a no-op after the first run.
 */
let initialized = false;
// Guards the native serial→comms RX feed so repeated bootstrap calls can't
// double-wire it (mirrors `feedsAttached` in comms.ts for the web path).
let nativeCommsFeedAttached = false;
export function initializeCalliopeConnection(): void {
  if (initialized) return;
  initialized = true;
  if (typeof window === 'undefined') return;
  if (isNativeMode()) {
    // Native host owns scanning, bonding, USB enumeration. We install the
    // inbound event surface so the host can push state/log/gatt/serial
    // events back, plus a native-mode reconnect daemon so the widget
    // catches up after the host drops a session (mini restart, brief
    // out-of-range, post-flash reboot).
    installNativeApi();
    // Feed native serial chunks into the Comms panel. Without this the web
    // path (attachCommsFeeds) is the only producer, so native-mode hosts show
    // an empty Comms panel even while data flows. The native `serialData`
    // event carries no transport tag, so RX is attributed to 'ble' — native
    // mode's primary link. Guarded so repeat init can't double-wire the feed.
    if (!nativeCommsFeedAttached) {
      nativeCommsFeedAttached = true;
      addNativeSerialListener((chunk) => pushRx('ble', chunk));
    }
    installNativeReconnectDaemon();
    // Auto-fire a BLE connect once on bootstrap. The Android side resolves
    // the target device from the parent app's paired-device pref, so this
    // is a no-op from the user's perspective — but without it the widget
    // would sit at "über App – warte auf Calliope" until the user manually
    // clicked Verbinden, even though the host is ready.
    setTimeout(() => { void connectCalliope('ble').catch(() => { /* surfaced via state */ }); }, 100);
    return;
  }
  attachCommsFeeds(addBleRawSubscriber, registerSerialDataListener);
  installReconnectDaemon();
  // Mini 2 flash-link tracking: an authorized-and-present J-Link counts as
  // connected (flash-only) across page loads and re-plugs.
  initJlinkUsbWatch();
  // Brief delay so the page has time to settle before we fire WebUSB calls.
  setTimeout(async () => {
    // Refresh the BLE permission flag first — the daemon's BLE side checks
    // `bleHasPermission` before doing anything.
    await refreshPairedBleStatus();
    // Now kick the daemon. It will try both transports on its own schedule.
    triggerReconnectEvaluation();
  }, 250);
}

// Touch the `connectCalliope` import so tree-shakers don't drop it from the
// bundle when only `flashCalliope` is consumed.
void connectCalliope;
