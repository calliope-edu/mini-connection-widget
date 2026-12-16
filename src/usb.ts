import {
  ConnectionStatus,
  DeviceError,
  ProgressStage,
  type FlashDataSource,
  type ProgressCallback,
} from '@microbit/microbit-connection';
import {
  createUSBConnection,
  DeviceSelectionMode,
  type MicrobitUSBConnection,
} from '@microbit/microbit-connection/usb';
import {
  updateState,
  getState,
  SUPPORT,
  usbAutoConnectAllowed,
  type CalliopeStatus,
} from './state';
import { appendLog } from './log';
import { detectCalliopeVersion, downloadHexFile } from './helpers';
import { jlinkHexImage, usbFlashDataSource } from './usb-flash-data';
import { awaitMini2FlashChoice } from './mini2-flash-fallback';
import { connectJLinkSerial } from './web-serial';
import { friendlyNameFromDeviceId } from './friendly-name';
import { startHeartbeat, stopHeartbeat } from './serial';
import { classifyUsbError, isExpectedRebootWindow, markExpectedReboot, SEGGER_JLINK_VENDOR_ID, connectionError, connectionErrorMessage } from './connection-errors';
import { flashViaJLinkMsdImage, SEGGER_USB_FILTERS } from './segger-jlink';
import { escalateUsbRecovery, requireUsbReplug } from './usb-recovery';
import {
  DAP_RESYNC_TIMEOUT_MS,
  DAPLINK_IDLE_WAIT_MS,
  DAPLINK_REOPEN_SETTLE_MS,
  DAPLINK_REOPEN_TIMEOUT_MS,
  DaplinkReopenPolicy,
  UsbTransferWatch,
  whileAnswering,
  withDeadline,
} from './daplink-watch';
import { disableLibraryUsbChooser, withChooserBlocked } from './chooser-gate';
import { pauseJacdacExchange, resumeJacdacExchange, stopJacdacExchange } from './jacdac';
import { forgetExchangeSightings } from './ram-scan';
import { pauseBlocksDapExchange, resumeBlocksDapExchange, stopBlocksDapExchange, reinitBlocksDapAfterFlash } from './blocks-dap';
import { pauseIotExchange, resumeIotExchange, stopIotExchange, reinitIotAfterFlash } from './iot-dap';
import { feedMlUsb, setMlUsbReopener } from './ml-usb';

let usbConn: MicrobitUSBConnection | null = null;
let usbInitPromise: Promise<MicrobitUSBConnection> | null = null;
let rxBuffer = '';

// Set by applyFlashProgress when a full byte-transfer pass reaches completion,
// reset at the start of each USB flash. Gates the post-flash reinit-race
// recovery (see flashCalliopeViaUsb's catch): we only treat a TRANSFER_WAIT
// throw as "flash succeeded, connection just needs a bounce" if the bytes
// actually made it to the board.
let flashByteTransferComplete = false;

/** Internal accessor — used by serial.ts/connect.ts/flash.ts. */
export function getUsbConn(): MicrobitUSBConnection | null { return usbConn; }
export function clearUsbConn(): void {
  usbConn = null;
  usbInitPromise = null;
  // Drop the registry along with the connection — the listeners were
  // attached to that specific MicrobitUSBConnection instance. A fresh
  // getUsbConnection() rebuilds the connection from scratch, and any
  // re-subscribers (comms feeds, scratch bridge) re-register through
  // registerSerialDataListener() on the new instance.
  serialListeners.clear();
  serialPaused = false;
  // The Jacdac + Blocks-DAP + IoT exchange loops were bound to that connection's
  // ArmDebug — stop them so a fresh connection re-scans rather than poking a
  // stale handle.
  stopJacdacExchange();
  stopBlocksDapExchange();
  stopIotExchange();
  // And forget what the sweeps saw. A sighting is an address in the RAM of the
  // device that was on the other end of THIS connection; the next cable may
  // hold a different mini running a different program. Keeping them would let
  // `wasExchangeSighted` report the previous device's runtime as this one's.
  forgetExchangeSightings();
}

// ---------------------------------------------------------------------------
// Serial-data listener registry + pause/resume
// ---------------------------------------------------------------------------
//
// Upstream's `MicrobitUSBConnection` auto-starts a polling loop the moment
// it sees a `serialdata` listener (`eventActivated`), and only stops it
// when the last listener is removed (`eventDeactivated`). With a chatty
// Blocks/MbitMore runtime in the picture, that polling shares the DAP
// `sendQueue` with the flash control commands — and `adi.disconnect`'s
// `dap.close()` racing with an in-flight `transferOut(SERIAL_READ)` is
// what produces "operation that changes the device state is in progress"
// / "AbortError: transferOut was cancelled" mid-flash.
//
// To kill the race cleanly we funnel ALL serialdata subscriptions through
// this registry instead of `usb.addEventListener` directly. `pauseSerialDataPolling`
// then removes them all in one shot — upstream sees `hasSerialEventListeners()`
// become false and stops polling. We wait briefly for the in-flight read
// to drain, then run the flash on a quiet `sendQueue`. After the flash
// `resumeSerialDataPolling` re-attaches the registered handlers, which
// triggers `eventActivated` and starts polling again. Net effect: zero
// concurrent USB traffic during the flash window without changing any
// public subscriber APIs.
type SerialDataHandler = (ev: { data: string }) => void;

const serialListeners = new Set<SerialDataHandler>();
let serialPaused = false;

/**
 * Subscribe a serialdata handler. Replaces direct
 * `usbConn.addEventListener('serialdata', handler)` calls so the registry
 * can pause/resume polling at flash boundaries. Returns a teardown
 * function.
 */
export function registerSerialDataListener(handler: SerialDataHandler): () => void {
  serialListeners.add(handler);
  if (!serialPaused && usbConn) {
    usbConn.addEventListener('serialdata', handler);
  }
  return () => {
    serialListeners.delete(handler);
    if (usbConn) {
      try { usbConn.removeEventListener('serialdata', handler); } catch { /* ignore */ }
    }
  };
}

/**
 * Detach every registered serialdata handler from upstream. Upstream's
 * `eventDeactivated` fires when the last listener leaves and calls
 * `stopSerialInternal`, which sets `polling = false`. The currently
 * in-flight read (if any) still has to drain — so we sleep briefly
 * before returning. ~150 ms is comfortably more than the 1 ms
 * `serialDelay` upstream uses + one full DAP round-trip.
 *
 * Calling pause when already paused is a no-op. The waiting sleep still
 * runs so callers can rely on "after pause(), no serial polling is
 * happening for at least settleMs ms".
 */
export async function pauseSerialDataPolling(settleMs = 150): Promise<void> {
  if (!serialPaused) {
    serialPaused = true;
    if (usbConn) {
      for (const h of serialListeners) {
        try { usbConn.removeEventListener('serialdata', h); } catch { /* ignore */ }
      }
    }
  }
  // The Jacdac exchange loop is a separate consumer of the same DAP sendQueue,
  // untouched by detaching serial listeners — pause it too so the flash sees a
  // quiet bus. The loop parks at the top of its next iteration; the settle
  // sleep below covers its (at most one) in-flight op draining.
  pauseJacdacExchange();
  pauseBlocksDapExchange();
  pauseIotExchange();
  await new Promise((r) => setTimeout(r, settleMs));
}

/**
 * Re-attach every registered serialdata handler. Upstream's
 * `eventActivated` fires when the first listener arrives and starts
 * polling again.
 */
export function resumeSerialDataPolling(): void {
  // Resume the exchange gates UNCONDITIONALLY — before the serialPaused
  // guard. clearUsbConn() (mid-flash cancel/recovery) resets serialPaused
  // without resuming the exchanges; if the guard ran first, the flash
  // finally's resume would early-return and leave blocks-dap/jacdac
  // paused forever (their lazy loop restarts are hard-gated on `paused`).
  resumeJacdacExchange();
  resumeBlocksDapExchange();
  resumeIotExchange();
  if (!serialPaused) return;
  serialPaused = false;
  if (!usbConn) return;
  for (const h of serialListeners) {
    try { usbConn.addEventListener('serialdata', h); } catch { /* ignore */ }
  }
}

/**
 * Stop and restart upstream's serial polling by detaching and re-attaching
 * every registered handler — the DAPLink counterpart of reopening the mini 2's
 * CDC port. ml-usb.ts calls it when the ML data program's stream went silent.
 * A no-op while a flash holds the bus.
 */
async function restartSerialDataPolling(): Promise<boolean> {
  const c = usbConn;
  if (!c || serialPaused) return false;
  // A reopen after a USB fault (recoverDaplinkSerial) or a target-reset
  // bounce is rebuilding polling already.
  if (daplinkResumeActive) return false;
  for (const h of serialListeners) {
    try { c.removeEventListener('serialdata', h); } catch { /* ignore */ }
  }
  await new Promise((r) => setTimeout(r, 150));
  if (usbConn !== c || serialPaused) return false;
  for (const h of serialListeners) {
    try { c.addEventListener('serialdata', h); } catch { /* ignore */ }
  }
  appendLog({ direction: 'info', text: 'USB serial polling restarted' });
  return true;
}
setMlUsbReopener('daplink', restartSerialDataPolling);

/** Map upstream's PascalCase status enum onto our lowercase API. */
function mapStatus(s: ConnectionStatus): CalliopeStatus {
  switch (s) {
    case ConnectionStatus.NoAuthorizedDevice:
    case ConnectionStatus.Disconnected:
      return 'disconnected';
    case ConnectionStatus.Connecting:
      return 'connecting';
    case ConnectionStatus.Connected:
      return 'connected';
    case ConnectionStatus.Paused:
      // Tab-hidden — treat as disconnected from the UI's perspective. The
      // lib auto-reconnects when the tab becomes visible again.
      return 'disconnected';
    default:
      return 'unknown';
  }
}

/**
 * Translate upstream's `ProgressStage` (Initializing/FindingDevice/
 * CheckingBond/ResettingDevice/Connecting/PartialFlashing/FullFlashing) onto
 * our 5-state UI flash phase + 0–100% number.
 */
function applyFlashProgress(stage: ProgressStage, progress: number | undefined): void {
  if (stage === ProgressStage.Initializing || stage === ProgressStage.FindingDevice) {
    updateState((s) => ({ ...s, flashPhase: 'check', flashProgress: undefined }));
    return;
  }
  if (stage === ProgressStage.CheckingBond || stage === ProgressStage.ResettingDevice) {
    updateState((s) => ({ ...s, flashPhase: 'reboot', flashProgress: undefined }));
    return;
  }
  if (stage === ProgressStage.Connecting) {
    updateState((s) => ({ ...s, flashPhase: 'prepare', flashProgress: undefined }));
    return;
  }
  // PartialFlashing / FullFlashing — actual byte transfer with 0..1 progress.
  const intPct = progress === undefined ? undefined : Math.round(progress * 100);
  // Only an EXACT 1.0 means the transfer pass completed (the library emits
  // per-page progress BEFORE writing each page, so >=0.98 could still have
  // pages unwritten — treating that as complete masked real mid-flash
  // failures as success). The library's rate limiter always delivers the
  // final value===1, so this never misses a genuinely completed pass.
  if (progress !== undefined && progress >= 1) flashByteTransferComplete = true;
  updateState((s) => ({
    ...s,
    flashPhase: 'flashing',
    flashProgress: intPct,
    flashPartial: stage === ProgressStage.PartialFlashing,
  }));
  if (intPct !== undefined) {
    appendLog({ direction: 'info', text: `Flash: ${intPct}%`, kind: 'flash-progress' });
  }
}

export async function getUsbConnection(): Promise<MicrobitUSBConnection> {
  if (usbConn) return usbConn;
  if (usbInitPromise) return usbInitPromise;
  if (typeof navigator === 'undefined' || !('usb' in navigator)) {
    updateState((s) => ({ ...s, usbStatus: 'unsupported' }));
    throw new DeviceError({ code: 'unsupported', message: 'WebUSB not supported in this browser' });
  }
  usbInitPromise = (async () => {
    const c = createUSBConnection({ deviceSelectionMode: DeviceSelectionMode.UseAnyAllowed });
    // The lib must never open the WebUSB picker by itself — after an unplug
    // its connect() would otherwise pop it from a background retry. The only
    // picker is requestCalliopeUsbDevice(), run from explicit user actions.
    disableLibraryUsbChooser(c);
    await c.initialize();
    // Exclude SEGGER J-Link OB (Calliope Mini 2 interface chip, VID 0x1366)
    // from the WebUSB picker AND the auto-attempt-on-load: the CMSIS-DAP /
    // DAPLink flash path can't drive a J-Link, so offering it here only yields
    // a confusing "Unable to claim interface"-style CMSIS-DAP failure. Mini 2
    // USB flashing goes through the dedicated segger-jlink transport instead.
    // (getFilteredAllowedDevices + chooseDevice both honor exclusionFilters.)
    c.setRequestDeviceExclusionFilters([{ vendorId: 0x1366 }]);
    c.addEventListener('status', (ev) => {
      const mapped = mapStatus(ev.status);
      // A close-and-reopen after a USB fault (recoverDaplinkSerial) passes
      // through Disconnected/Connecting for a few hundred ms. The mini stays
      // connected for everyone downstream: no banner, no daemon, no
      // program-type re-probe, no reset of the ML stream watch.
      if (quietBounce && mapped !== 'connected') return;
      if (mapped === 'connected') {
        watchUsbTransfers(c.getDevice());
        if (!quietBounce) reopenPolicy.reset();
      }
      const dev = c.getDevice();
      const pn = dev?.productName ?? undefined;
      // Hardware version over USB. Unlike BLE — which fingerprints the GATT
      // service set authoritatively (boardVersionFromServices) — the only
      // Calliope-specific signal DAPLink exposes here is the productName; a
      // mini 3 reports "Arm Calliope mini V3 CMSIS-DAP". When the name carries
      // a version digit we trust it (V3 ⇒ mini 3). Otherwise any device that
      // still connects over this CMSIS-DAP path is a legacy Calliope, so once
      // connected we default to V1 — the safe bet: it picks the DAL Blocks
      // runtime and trips the editor's "mini 3 only" gate rather than leaving
      // the version unknown (which BLE never does). A mini 2's SEGGER J-Link
      // interface (VID 0x1366) is excluded from this transport and flashes via
      // segger-jlink.ts, so it can't reach this handler — the vendorId branch
      // only matters if that exclusion is ever lifted.
      let cv = detectCalliopeVersion(pn, undefined);
      if (!cv && mapped === 'connected') {
        cv = dev?.vendorId === SEGGER_JLINK_VENDOR_ID ? 'V2' : 'V1';
      }
      // FICR.DEVICEID[1] from DAPLink — same number the firmware feeds
      // into `microbit_friendly_name`. Throws when not yet connected, so
      // we only attempt it on the connected transition.
      let friendly: string | undefined;
      if (mapped === 'connected') {
        try {
          const id = c.getDeviceId();
          if (typeof id === 'number' && id !== 0) {
            friendly = friendlyNameFromDeviceId(id);
          }
        } catch { /* not-connected race — leave undefined */ }
      }
      updateState((s) => {
        if (s.flashTransport === 'usb' && mapped !== 'connected') return s;
        return {
          ...s,
          usbStatus: mapped,
          usbDeviceName: mapped === 'connected'
            ? (pn ?? s.usbDeviceName ?? 'Calliope mini (USB)')
            : s.usbDeviceName,
          usbError: mapped === 'connected' ? undefined : s.usbError,
          calliopeVersion: cv ?? s.calliopeVersion,
          // A USB-side verdict is definitive — clears any BLE "Mini 1 or 2?" guess.
          versionAmbiguous: cv ? false : s.versionAmbiguous,
          friendlyName: friendly ?? s.friendlyName,
          connectedAt: mapped === 'connected' && !quietBounce ? Date.now() : s.connectedAt,
        };
      });
      if (mapped === 'connected') {
        startHeartbeat();
        appendLog({ direction: 'info', text: 'Connected (USB)' });
      } else {
        if (getState().bleStatus !== 'connected') stopHeartbeat();
        if (mapped === 'disconnected') appendLog({ direction: 'info', text: 'Disconnected (USB)' });
      }
    });
    c.addEventListener('backgrounderror', (ev) => {
      const msg = ev.error.message;
      // Our own reopen (recoverDaplinkSerial) closes the device under the
      // polling loop: its cancelled transfer is expected.
      if (daplinkResumeActive) {
        appendLog({ direction: 'info', text: `USB background (during reopen): ${msg}` });
        return;
      }
      // A transfer error that ended serial polling (seen on a mini 3 while it
      // is shaken; the mini keeps sending). The `serialreset` that follows
      // reopens the device at once rather than through the target-reset path.
      if (
        ev.event === 'serialdata'
        && !isExpectedRebootWindow()
        && classifyUsbError(ev.error).kind === 'transfer-transient'
      ) {
        serialTransferError = true;
        appendLog({ direction: 'info', text: `USB serial transfer error: ${msg}` });
        return;
      }
      // Reboots, pairing-mode entries and DFU triggers all cause expected
      // USB transferOut errors. Log to comms but don't surface a toast —
      // the retry path in `runFlashWithTransferRetry` or the natural
      // reconnect handles recovery.
      if (isExpectedRebootWindow()) {
        appendLog({ direction: 'info', text: `USB background (expected reboot): ${msg}` });
        return;
      }
      const classified = classifyUsbError(ev.error);
      // 'transfer-transient' errors are still in flight for retry in the
      // flash dispatcher — surface as info only.
      if (classified.kind === 'transfer-transient') {
        appendLog({ direction: 'info', text: `USB transient: ${msg}` });
        return;
      }
      updateState((s) => ({
        ...s,
        usbStatus: 'error',
        usbError: classified.error,
        flashProgress: s.flashTransport === 'usb' ? undefined : s.flashProgress,
      }));
      appendLog({ direction: 'error', text: msg });
    });
    // Pressing RESET on the mini resets only the target nRF; the DAPLink
    // interface chip stays USB-enumerated, so the lib never fires a
    // usb.disconnect (this.usbDevice stays set, status stays Connected) and the
    // reconnect daemon — armed only on a connected→!connected edge — never runs.
    // The target reset only tears down the serial read loop, which the lib
    // signals via 'serialreset'. Mirror the mini-2 CDC silent resume: bounce
    // the (still-enumerated) connection in place to rebuild SWD + serial with
    // no picker and no user gesture.
    c.addEventListener('serialreset', () => {
      if (daplinkResumeActive) return;
      if (serialTransferError) {
        serialTransferError = false;
        void recoverDaplinkSerial(c, 'a transfer error');
        return;
      }
      void attemptSilentDaplinkResume(c);
    });
    startDaplinkWatchdog(c);
    usbConn = c;
    // Wire the rxBuffer line parser through the registry so it gets
    // detached during flash pause along with every other subscriber.
    // `usbConn` must already be set when registerSerialDataListener
    // tries to attach to the connection.
    registerSerialDataListener((data) => {
      // `SerialData.data` is a string chunk of bytes. Buffer at the emitter
      // and emit whole lines.
      rxBuffer += data.data;
      let idx: number;
      while ((idx = rxBuffer.indexOf('\n')) >= 0) {
        const line = rxBuffer.slice(0, idx).replace(/\r$/, '');
        rxBuffer = rxBuffer.slice(idx + 1);
        if (line) appendLog({ direction: 'rx', text: line });
      }
    });
    // The ml-trainer's ML data program streams binary frames over this
    // serial port; ml-usb.ts recognises and relays them. Registered per
    // connection, like the line parser above, so it survives clearUsbConn().
    registerSerialDataListener((data) => feedMlUsb('daplink', data.data));
    return c;
  })();
  return usbInitPromise;
}

export async function connectWithRetry(c: MicrobitUSBConnection, tries = 3): Promise<void> {
  let lastErr: unknown;
  // Settle delays: { 500ms, 1200ms, 2000ms }. The Windows kernel often
  // needs ~1.5 s to fully release the DAPLink endpoint after a previous
  // disconnect; coming back faster than that hits the same stale handle.
  // `device-disconnected` cases get an extra bump (doubles the next wait)
  // because that's the kernel-release race specifically.
  const baseSettleMs = [500, 1200, 2000];
  for (let i = 0; i < tries; i++) {
    try {
      await c.connect();
      return;
    } catch (err) {
      lastErr = err;
      const code = err instanceof DeviceError ? err.code : '';
      if (code === 'no-device-selected' || code === 'aborted' || code === 'unsupported') throw err;
      // Another tab/process holds the DAPLink — retrying immediately would
      // just hit the same lock. Surface the recovery modal and stop.
      if (code === 'device-in-use') throw err;
      appendLog({ direction: 'info', text: `Connect attempt ${i + 1} failed: ${(err as Error).message}` });
      const base = baseSettleMs[Math.min(i, baseSettleMs.length - 1)];
      const settleMs = code === 'device-disconnected' ? base * 2 : base;
      await new Promise((r) => setTimeout(r, settleMs));
    }
  }
  throw lastErr;
}

/**
 * Wait until the USB connection actually reports `Connected`. Upstream
 * `c.connect()` resolves before the status event fires, so calling
 * `c.flash()` immediately after triggers "Must be connected now". Poll the
 * status field with a short interval — once the lib settles into Connected,
 * resolve. If `timeoutMs` elapses, resolve anyway and let the caller try
 * (the lib's own error will surface).
 */
async function waitForUsbConnected(c: MicrobitUSBConnection, timeoutMs = 2_000): Promise<void> {
  const isConnected = (): boolean => (c.status as ConnectionStatus) === ConnectionStatus.Connected;
  if (isConnected()) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    if (isConnected()) return;
  }
}

/**
 * Outcome of a USB flash attempt. Lets the dispatcher distinguish a completed
 * flash from one that was merely *deferred* to the recovery ladder, so it can
 * decide whether to keep the user's flash intent pending (see
 * `pendingFlash`/the auto-resume hook in `flash.ts`).
 *
 *  - `flashed`    — the transfer completed.
 *  - `deferred`   — connect (or the transfer) failed with a recoverable error;
 *                   the USB recovery ladder (replug → reconnect → reload) is now
 *                   armed. The caller should keep the flash pending so it
 *                   auto-resumes the moment USB comes back.
 *  - `aborted`    — the user dismissed the picker / no device, or a
 *                   non-recoverable error with no recovery path. Drop the intent.
 *  - `unsupported`— no WebUSB in this browser.
 */
export type UsbFlashOutcome = 'flashed' | 'deferred' | 'aborted' | 'unsupported';

/** DAPLink / CMSIS-DAP interface (Calliope mini 1 & 3). */
const DAPLINK_VENDOR_ID = 0x0d28;

/**
 * Dev-mode escape hatch: when on, the USB flash picker drops ALL filters
 * (`filters: []` → every USB device shows, even a keyboard), for debugging
 * device enumeration. Off by default; the host wires it to its debug toggle.
 */
let usbPickerAllDevices = false;
export function setUsbPickerAllDevices(enabled: boolean): void {
  usbPickerAllDevices = enabled;
}

/**
 * Auto-route the USB interface chip before the CMSIS-DAP connect.
 *
 * A Calliope mini 2 exposes a SEGGER J-Link OB (VID 0x1366) that the CMSIS-DAP
 * flash path can't drive; mini 1 & 3 expose DAPLink (VID 0x0d28). Rather than
 * make the user choose a transport, we show ONE combined WebUSB picker (DAPLink
 * + every J-Link OB layout) and decide from the *picked device*:
 *
 *  - J-Link  → flash it right here over the SEGGER MSD transport; return the
 *              outcome. On failure (e.g. old J-Link OB firmware) surface the
 *              download+drag hint.
 *  - DAPLink → return `null`. The device is now browser-authorized, so the
 *              caller's normal `connectWithRetry` (UseAnyAllowed) reuses it with
 *              NO second picker, and flashing continues down the CMSIS-DAP path.
 *  - picker dismissed → `'aborted'`.
 */
/**
 * Show the combined Calliope USB picker — DAPLink (mini 1/3) + every J-Link OB
 * layout (mini 2) — or EVERY USB device when dev-mode `setUsbPickerAllDevices`
 * is on. Returns the picked device, or null if the picker was dismissed / WebUSB
 * is unavailable. Shared by the flash path (below) and the connect path
 * (connect.ts), so both offer the same device list.
 *
 * WebUSB globals (`navigator.usb`, `USBDevice`) are only typed under this
 * package's own tsconfig (@types/w3c-web-usb); a consumer that type-checks these
 * sources (e.g. campus svelte-check) has no such lib, so we go through `any` and
 * the `'usb' in navigator` guard used elsewhere in this file.
 */
export async function requestCalliopeUsbDevice(): Promise<any | null> {
  if (typeof navigator === 'undefined' || !('usb' in navigator)) return null;
  const usb = (navigator as unknown as { usb: { requestDevice(opts: unknown): Promise<any> } }).usb;
  const requestOptions = usbPickerAllDevices
    ? { filters: [] }
    : { filters: [{ vendorId: DAPLINK_VENDOR_ID }, ...SEGGER_USB_FILTERS] };
  try {
    return await usb.requestDevice(requestOptions);
  } catch {
    return null;
  }
}

/** True when a picked WebUSB device is a SEGGER J-Link OB (Calliope mini 2). */
export function isSeggerJLinkDevice(device: any): boolean {
  return device != null && device.vendorId === SEGGER_JLINK_VENDOR_ID;
}

/**
 * Record the mini 2's J-Link WebUSB flash link as connected. Called the moment
 * the combined picker grants a J-Link (connect.ts) — BEFORE the Web Serial
 * picker — so a dismissed CDC picker still leaves the device visibly connected
 * and flashable. The grant itself lives in browser permissions (reused via
 * getDevices()); this state field is the UI/dispatcher-visible mirror.
 */
export function setJlinkUsbConnected(): void {
  updateState((s) => {
    // Don't clobber an active DAPLink session's identity: plugging in an
    // (authorized) mini 2 while a mini 1/3 is connected must not relabel the
    // device card / version — the DAPLink device is the one in use.
    const dapActive = s.usbStatus === 'connected';
    return {
      ...s,
      jlinkUsbStatus: 'connected',
      usbDeviceName: dapActive ? s.usbDeviceName : 'Calliope mini 2 (USB)',
      calliopeVersion: dapActive ? s.calliopeVersion : 'V2',
      versionAmbiguous: dapActive ? s.versionAmbiguous : false,
      // The J-Link doesn't report the mini's friendly name; one left over from
      // a mini 1/3 that was on USB before would show that board's pattern.
      friendlyName: dapActive || s.bleStatus === 'connected' ? s.friendlyName : undefined,
      usbError: undefined,
      userDisconnectedUsb: false,
      connectedAt: s.connectedAt ?? Date.now(),
    };
  });
}

/** Drop the J-Link flash-link state (device unplugged / user disconnect). */
export function clearJlinkUsb(): void {
  updateState((s) => (s.jlinkUsbStatus === 'disconnected' ? s : {
    ...s,
    jlinkUsbStatus: 'disconnected',
    // Leave usbDeviceName/calliopeVersion to whichever transport still holds
    // the device; the CDC read loop clears its own state independently.
  }));
}

/** True for a DAPLink interface (Calliope mini 1/3) as WebUSB lists it. */
export function isDaplinkDevice(device: any): boolean {
  return device != null && device.vendorId === DAPLINK_VENDOR_ID && device.productId === 0x0204;
}

// True while `reconnectKnownDaplink` opens a board. The DAPLink connect doesn't
// show as `usbStatus: 'connecting'`, so a mini 2 plugged in during that window
// checks this as well.
let daplinkAutoConnectInFlight = false;

/**
 * Silently reconnect a DAPLink board (mini 1/3) the browser already knows and
 * that is on USB right now (`getDevices()`), with the chooser blocked. Returns
 * false when there is none, or when another mini holds USB by now
 * (`usbAutoConnectAllowed`). Throws when the connect fails, so the reconnect
 * daemon retries on its backoff.
 */
export async function reconnectKnownDaplink(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !('usb' in navigator)) return false;
  const usb = (navigator as unknown as { usb: { getDevices(): Promise<any[]> } }).usb;
  const devices = await usb.getDevices();
  if (!devices.some((d) => isDaplinkDevice(d))) return false;
  if (!usbAutoConnectAllowed(getState())) return false;
  daplinkAutoConnectInFlight = true;
  try {
    const c = await getUsbConnection();
    // The connect normally reuses an allowed device (no chooser); should it ever
    // fall through to requestDevice, a background attempt must not pop the OS
    // picker (see chooser-gate.ts).
    await withChooserBlocked(() => c.connect());
    return true;
  } finally {
    daplinkAutoConnectInFlight = false;
  }
}

/**
 * Keep `jlinkUsbStatus` honest across plug events and page loads:
 *  - on init, an already-authorized J-Link that's present (getDevices) counts
 *    as connected — flashing works without any picker;
 *  - WebUSB 'connect'/'disconnect' events (they only fire for authorized
 *    devices) flip the state as the cable comes and goes.
 * Both only while no other mini holds USB (`usbAutoConnectAllowed`): a mini 2
 * plugged in next to a connected mini 1/3 stays out of the way.
 * Called once from `initializeCalliopeConnection`.
 */
export function initJlinkUsbWatch(): void {
  if (typeof navigator === 'undefined' || !('usb' in navigator)) return;
  const usb = (navigator as any).usb;
  const resume = () => {
    const s = getState();
    if (s.userDisconnectedUsb) return;
    if (!usbAutoConnectAllowed(s) || daplinkAutoConnectInFlight) {
      appendLog({ direction: 'info', text: 'Calliope mini 2 (J-Link) on USB, but another mini is connected — not taking over.' });
      return;
    }
    appendLog({ direction: 'info', text: 'Calliope mini 2 (J-Link) on USB and authorized — flash link ready.' });
    setJlinkUsbConnected();
    // Re-link the CDC serial silently when its grant survived (no picker, no
    // gesture needed) — the mini 2 counterpart of the DAPLink/BLE reconnect
    // daemon. A cancelled outcome just means "no grant"; flash-only stands.
    void connectJLinkSerial({ silentOnly: true });
  };
  void (async () => {
    try {
      const devices: any[] = await usb.getDevices();
      if (devices.some((d) => isSeggerJLinkDevice(d))) resume();
    } catch { /* ignore */ }
  })();
  try {
    usb.addEventListener('connect', (ev: any) => {
      if (isSeggerJLinkDevice(ev?.device)) resume();
    });
    usb.addEventListener('disconnect', (ev: any) => {
      if (isSeggerJLinkDevice(ev?.device)) clearJlinkUsb();
    });
  } catch { /* ignore */ }
}

/**
 * Flash a specific SEGGER J-Link device (Calliope mini 2) via the MSD-image path,
 * driving the widget flash state. Shared by the picker path
 * (`pickAndMaybeFlashJLink`) and the already-connected path
 * (`flashConnectedMini2`). The J-Link bulk interface is independent of the CDC
 * serial port, so a Web Serial comms link can stay open across the flash.
 */
async function flashJLinkDevice(device: any, hex: string, name: string): Promise<UsbFlashOutcome> {
  appendLog({ direction: 'info', text: `Flashing via USB (J-Link / mini 2) "${name}"` });
  // The picked/held device is live — reflect the flash link so the mini 2
  // reads as connected even when the CDC serial was never added.
  setJlinkUsbConnected();
  // Reduce a Universal Hex to its nRF51 image once, up front: a hex without
  // one fails the same way on every attempt, so it gets no retry and no
  // retry/download modal. The image is also what the modal's download saves:
  // the MINI drive is served by the same J-Link OB firmware, so drag & drop
  // of a Universal Hex runs into the same limit on old firmware.
  let image: string;
  try {
    image = jlinkHexImage(hex);
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    appendLog({ direction: 'error', text: `J-Link flash: ${msg}` });
    updateState((s) => ({ ...s, usbError: connectionErrorMessage('usb', msg) }));
    return 'aborted';
  }
  const enterFlashState = () => updateState((s) => ({
    ...s,
    flashTransport: 'usb',
    flashPhase: 'flashing',
    flashProgress: 0,
    flashPartial: false,
    usbError: undefined,
    lastFlashName: name,
  }));
  const leaveFlashState = () => updateState((s) => ({
    ...s,
    flashTransport: undefined,
    flashPhase: undefined,
    flashProgress: undefined,
    flashPartial: undefined,
  }));
  enterFlashState();
  let attempts = 0;
  for (;;) {
    try {
      attempts++;
      await flashViaJLinkMsdImage(device, image, {
        onProgress: (f) => updateState((s) => ({ ...s, flashProgress: Math.round(f * 100) })),
        onLog: (line) => appendLog({ direction: 'info', text: `jlink: ${line}` }),
      });
      leaveFlashState();
      updateState((s) => ({ ...s, lastFlashAt: Date.now() }));
      appendLog({ direction: 'info', text: `Flash finished (J-Link): ${name}` });
      return 'flashed';
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      appendLog({ direction: 'error', text: `J-Link flash failed (attempt ${attempts}): ${msg}` });
      // One silent auto-retry: intermittent claim/enumeration races (Windows
      // releasing the composite device, a previous session's lingering claim)
      // routinely clear after a short settle — don't bother the user for those.
      if (attempts === 1) {
        await new Promise((r) => setTimeout(r, 1_200));
        continue;
      }
      // Out of automatic options — ask via modal: retry again, download the
      // hex for drag&drop onto the MINI drive, or give up. (Previously this
      // was an inline hint the state roll-up could even swallow.)
      leaveFlashState();
      const choice = await awaitMini2FlashChoice(name, attempts, msg);
      if (choice === 'retry') {
        enterFlashState();
        continue;
      }
      if (choice === 'download') {
        downloadHexFile(image, name);
        return 'aborted';
      }
      updateState((s) => ({ ...s, usbError: connectionError('usb-mini2-jlink') }));
      return 'aborted';
    }
  }
}

/** Find an already-authorized SEGGER J-Link via getDevices() — no picker. */
async function getAuthorizedJLinkDevice(): Promise<any | null> {
  if (typeof navigator === 'undefined' || !('usb' in navigator)) return null;
  const usb = (navigator as unknown as { usb: { getDevices(): Promise<any[]> } }).usb;
  try {
    const devices = await usb.getDevices();
    return devices.find((d) => d.vendorId === SEGGER_JLINK_VENDOR_ID) ?? null;
  } catch {
    return null;
  }
}

/**
 * Flash a Calliope mini 2 that's already connected for comms (Web Serial). Its
 * J-Link WebUSB device was authorized during connect, so reuse it via
 * getDevices() — no re-prompt and no transport-choice modal. Falls back to the
 * picker only if the grant somehow vanished.
 */
export async function flashConnectedMini2(hex: string, name: string): Promise<UsbFlashOutcome> {
  let device = await getAuthorizedJLinkDevice();
  if (!device) {
    // Grant vanished (device unplugged / permissions cleared) — reflect that,
    // then fall back to the picker.
    clearJlinkUsb();
    device = await requestCalliopeUsbDevice();
    if (!isSeggerJLinkDevice(device)) {
      updateState((s) => ({ ...s, usbStatus: 'disconnected' }));
      return 'aborted';
    }
  }
  return flashJLinkDevice(device, hex, name);
}

async function pickAndMaybeFlashJLink(hex: string, name: string): Promise<UsbFlashOutcome | null> {
  const device = await requestCalliopeUsbDevice();
  if (device === null) {
    // Picker dismissed / nothing selected — a cancel, not a recoverable failure.
    updateState((s) => ({ ...s, usbStatus: 'disconnected' }));
    return 'aborted';
  }
  if (!isSeggerJLinkDevice(device)) {
    // DAPLink (mini 1/3) — leave it authorized; the CMSIS-DAP path takes over.
    return null;
  }
  return flashJLinkDevice(device, hex, name);
}

export interface UsbFlashOptions {
  /**
   * Skip the CMSIS-DAP partial flash and go straight to the DAPLink
   * vendor-command full flash. Set for the Blocks runtime hex (see
   * `FlashOptions.forceFullDfu` in flash.ts): its image is declared
   * partial-unsafe, and the partial path's overlapped SWD/NVMC writes are
   * exactly what produced the "dark display, shrinking changed-pages"
   * multi-attempt failures.
   */
  forceFullDfu?: boolean;
}

export async function flashCalliopeViaUsb(hex: string, name: string, opts: UsbFlashOptions = {}): Promise<UsbFlashOutcome> {
  if (!SUPPORT.usb) {
    updateState((s) => ({ ...s, usbStatus: 'error', usbError: connectionError('usb-unsupported') }));
    return 'unsupported';
  }
  let c: MicrobitUSBConnection;
  try {
    c = await getUsbConnection();
  } catch (err) {
    updateState((s) => ({ ...s, usbStatus: 'error', usbError: connectionErrorMessage('usb', (err as Error).message) ?? connectionError('usb-unknown') }));
    return 'aborted';
  }
  if (c.status !== ConnectionStatus.Connected) {
    // Nothing connected yet → one combined picker that also lists mini 2 J-Link
    // devices. A J-Link pick is flashed via SEGGER inside here; a DAPLink pick
    // falls through (now authorized) to the CMSIS-DAP connect below.
    const routed = await pickAndMaybeFlashJLink(hex, name);
    if (routed) return routed;
    try {
      await connectWithRetry(c);
    } catch (err) {
      const classified = classifyUsbError(err);
      if (classified.kind === 'no-device') {
        // User dismissed the picker / selected nothing — a cancel, not a
        // recoverable failure. No recovery ladder, so drop the flash intent.
        updateState((s) => ({ ...s, usbStatus: 'disconnected' }));
        return 'aborted';
      }
      updateState((s) => ({ ...s, usbStatus: 'error', usbError: classified.error }));
      if (classified.kind === 'device-in-use' || classified.kind === 'device-disconnected') {
        // A cable/lock hiccup (common right after plugging in, before the OS
        // releases the DAPLink endpoint). The recovery ladder is now armed —
        // report 'deferred' so the caller keeps the flash intent pending and the
        // transport-connected hook re-fires it once USB is back.
        escalateUsbRecovery(classified.kind);
        return 'deferred';
      }
      return 'aborted';
    }
  }
  // `c.connect()` resolves before the lib's internal status flips to
  // Connected. Calling flash() in that window yields "Must be connected now".
  // Wait for the status to actually settle.
  await waitForUsbConnected(c);

  updateState((s) => ({
    ...s,
    flashTransport: 'usb',
    flashProgress: 0,
    flashPhase: 'check',
    flashPartial: undefined,
    usbError: undefined,
    lastFlashName: name,
  }));

  appendLog({ direction: 'info', text: `Flashing via USB "${name}"` });

  // Upstream's `FlashDataSource` is `(boardVersion) => Promise<string|Uint8Array>`.
  // A Universal Hex is split into the connected board's image here: the
  // library's partial flash can't parse the Universal Hex record types and
  // would fail instead of falling back (see usb-flash-data.ts). The size is
  // logged after the split, so it is the image that actually gets flashed.
  const splitSource = usbFlashDataSource(hex);
  const dataSource: FlashDataSource = async (boardVersion) => {
    const data = await splitSource(boardVersion);
    appendLog({
      direction: 'info',
      text: `Flash image for ${boardVersion}: ${Math.round(data.length / 1024)} KB`,
    });
    return data;
  };
  const progress: ProgressCallback = applyFlashProgress;

  // Pull every serialdata subscriber off the connection before flashing.
  // Without this the polling loop keeps the DAP sendQueue busy and races
  // adi.disconnect's dap.close → "operation that changes the device state
  // is in progress" / cancelled-transferOut. The pause sleeps long enough
  // for the in-flight read to finish draining, so flash sees a quiet bus.
  appendLog({ direction: 'info', text: 'Pausing serial polling for flash' });
  await pauseSerialDataPolling();

  flashByteTransferComplete = false;
  let outcome: UsbFlashOutcome = 'flashed';
  try {
    await runFlashWithTransferRetry(c, dataSource, progress, opts);
    updateState((s) => ({
      ...s,
      flashTransport: undefined,
      flashProgress: undefined,
      flashPhase: undefined,
      flashPartial: undefined,
      lastFlashAt: Date.now(),
    }));
    appendLog({ direction: 'info', text: `Flash finished: ${name}` });
    // USB connection persists across flash (the lib reinitialises serial
    // automatically) — no manual reconnect needed.
  } catch (err) {
    // The flash bytes were fully written but the library's post-flash
    // adi.reinit() raced the target's reboot: its first SWD read returned
    // TRANSFER_WAIT, and upstream's cleanup closed the USB transport while
    // leaving connection.device dangling with status stuck at "Connected".
    // Resuming serial against that half-dead handle is the "No device opened"
    // the user hits — today only a manual Cancel + reconnect clears it. Do
    // that automatically: bounce the same connection once the board is back,
    // then let the finally re-arm serial on the healed handle.
    if (flashByteTransferComplete && isPostFlashReinitRace(err)) {
      appendLog({ direction: 'info', text: 'Flash OK; post-flash SWD reinit raced the reboot — auto-recovering USB' });
      const recovered = await recoverUsbAfterFlashReboot(c, name);
      if (recovered) {
        // The throw may have escaped BEFORE the library's own post-partial
        // cortexM.reset() ran — in that case the core is still parked at the
        // flash-copy routine's bkpt and the display stays dark despite all
        // bytes being on the board. Reset explicitly so the new program runs.
        try {
          await c.softwareReset();
          appendLog({ direction: 'info', text: 'Post-recovery target reset issued' });
        } catch (resetErr) {
          appendLog({ direction: 'info', text: `Post-recovery reset failed (${(resetErr as Error).message}) — press the reset button if the display stays dark` });
        }
        updateState((s) => ({
          ...s,
          flashTransport: undefined,
          flashProgress: undefined,
          flashPhase: undefined,
          flashPartial: undefined,
          usbError: undefined,
          lastFlashAt: Date.now(),
        }));
        appendLog({ direction: 'info', text: `Flash finished: ${name}` });
        return 'flashed';
      }
      // Recovery didn't take (board slow to boot / cable pulled) — fall
      // through to the normal error state so the user can still recover
      // manually with Cancel + reconnect.
    }
    const classified = classifyUsbError(err);
    updateState((s) => ({
      ...s,
      flashTransport: undefined,
      usbStatus: 'error',
      usbError: classified.error,
      flashProgress: undefined,
      flashPhase: undefined,
    }));
    appendLog({ direction: 'error', text: `Flash failed: ${(err as Error).message}` });
    // Mirror the connect-path routing: drive the banner's recovery ladder. The
    // "Verbinden" rung is a real user gesture, so it can run `requestDevice` if
    // the session was wiped. When the ladder is armed the flash is only
    // deferred, not abandoned — report that so the caller keeps the intent
    // pending and the transport-connected hook re-fires it after reconnect.
    if (classified.kind === 'device-in-use' || classified.kind === 'device-disconnected') {
      escalateUsbRecovery(classified.kind);
      outcome = 'deferred';
    } else {
      outcome = 'aborted';
    }
  } finally {
    // The flash reset the target, so ArmDebug's cached SWD state is stale: force
    // the next Blocks-DAP scan to reinit the debug session rather than resume on
    // the pre-flash mailbox / stale cache (else "exchange buffer not found" until
    // a full reconnect). Must run BEFORE resume below — resume un-pauses the
    // Blocks-DAP gate, and a queued frame could otherwise lazily restart the
    // exchange loop on the stale session just for this to kill it mid-scan.
    reinitBlocksDapAfterFlash();
    // Same for the IoT channel: stale SWD cache, and the freshly flashed program
    // may put its mailbox somewhere else (or not have one at all).
    reinitIotAfterFlash();
    // Re-attach every subscriber. Upstream's eventActivated fires on the
    // first listener and starts polling again. Safe to call even when
    // the connection was wiped — `usbConn` may now be null and resume
    // becomes a no-op; the next getUsbConnection() will replay the
    // subscriptions via registerSerialDataListener.
    resumeSerialDataPolling();
    appendLog({ direction: 'info', text: 'Serial polling resumed' });
  }
  return outcome;
}

/**
 * WebUSB throws several recoverable error variants mid-flash:
 *
 *  - "Failed to execute 'transferOut' on 'USBDevice': A transfer error
 *    has occurred" — stale endpoint state on the host side.
 *  - "Failed to execute 'transferOut' on 'USBDevice': The transfer was
 *    cancelled" (AbortError) — pending USB transfer aborted because the
 *    transport was closed mid-flight by upstream's own
 *    `withEnrichedErrors` disconnect.
 *  - "Failed to execute 'close' on 'USBDevice': An operation that
 *    changes the device state is in progress" — adi.disconnect's
 *    dap.close races with an in-flight transferOut from the polling
 *    loop (the chatty-runtime case).
 *
 * Recovery: up to 3 attempts with backoff (800ms, 1500ms, 2500ms).
 * Windows USB sometimes needs multiple settle windows on back-to-back
 * transients. Bails early when upstream's `usbDevice` is gone — that
 * means the OS fired `usb.disconnect` and any reconnect needs a user
 * gesture, which we don't have inside a flash() callback. The surrounding
 * modal handles that case.
 */
const TRANSFER_RETRY_SETTLE_MS = [800, 1500, 2500];

async function runFlashWithTransferRetry(
  c: MicrobitUSBConnection,
  dataSource: FlashDataSource,
  progress: ProgressCallback,
  opts: UsbFlashOptions = {},
): Promise<void> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= TRANSFER_RETRY_SETTLE_MS.length; attempt++) {
    try {
      if (attempt > 0) {
        // Reset the UI flash phase between attempts so the progress bar
        // doesn't jump backwards visually.
        updateState((s) => ({ ...s, flashPhase: 'check', flashProgress: undefined }));
      }
      // Each pass is a fresh transfer — a stale completion flag from a pass
      // that reached 100% and then died transiently must not launder a
      // failure of THIS pass into reported success (the "dark display,
      // shrinking changed-pages" bug).
      flashByteTransferComplete = false;
      await c.flash(dataSource, {
        partial: !opts.forceFullDfu,
        progress,
        minimumProgressIncrement: 0.05,
      });
      return;
    } catch (err) {
      lastErr = err;
      if (!isTransientUsbTransferError(err)) throw err;
      // If upstream's `usb.disconnect` event fired, `getDevice()` returns
      // undefined and a reconnect would need a user gesture. Bail out and
      // let the surrounding modal handle it.
      if (!c.getDevice()) throw err;
      if (attempt >= TRANSFER_RETRY_SETTLE_MS.length) {
        // Exhausted retries — propagate the last error.
        throw err;
      }
      const settleMs = TRANSFER_RETRY_SETTLE_MS[attempt];
      appendLog({
        direction: 'info',
        text: `USB transfer error #${attempt + 1} (${(err as Error).message}) — bouncing connection (settle ${settleMs}ms) and retrying`,
      });
      try {
        await c.disconnect();
      } catch { /* ignore — we're about to reconnect anyway */ }
      await new Promise((r) => setTimeout(r, settleMs));
      try {
        await c.connect();
      } catch (reconnectErr) {
        throw new Error(
          `USB transfer error; reconnect failed: ${(reconnectErr as Error).message}`,
        );
      }
      // `c.connect()` returns before status flips to Connected. Without
      // the wait, flash() throws "Must be connected now".
      await waitForUsbConnected(c);
    }
  }
  throw lastErr ?? new Error('USB flash failed after retries');
}

/**
 * Match the WebUSB transfer errors we know are recoverable by bouncing
 * the connection. Three families:
 *
 *  - "transferOut|transferIn: A transfer error has occurred" — stale
 *    endpoint state.
 *  - "transferOut|transferIn: The transfer was cancelled" (AbortError)
 *    — transport closed mid-flight, typically by upstream's own
 *    `withEnrichedErrors` disconnect after a stale DAP response.
 *  - "close: An operation that changes the device state is in progress"
 *    — adi.disconnect's dap.close races with an in-flight transferOut
 *    from the polling loop while a chatty runtime is streaming serial.
 *
 * Other USB errors (device unplugged, permission revoked, no DAPLink)
 * need user attention and stay non-recoverable.
 */
function isTransientUsbTransferError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? '';
  const name = (err as Error)?.name ?? '';
  if (/operation that changes the device state is in progress/i.test(msg)) return true;
  if (!/transferOut|transferIn/i.test(msg)) return false;
  return (
    /transfer error/i.test(msg)
    || /was cancelled|was canceled|aborted/i.test(msg)
    || name === 'AbortError'
  );
}

/**
 * The distinctive throw when the library's post-flash `adi.reinit()` hits the
 * target mid-reboot: a single-operation SWD debug-port read returns
 * TRANSFER_WAIT — "Transfer WAIT (target busy, retries exhausted) at operation
 * 0/1". We match WAIT + target-busy rather than the exact "0/1" so a wording
 * tweak upstream doesn't silently disable recovery. Distinct from a mid-flash
 * transfer error (those are `transferOut`/`transferIn` and handled by
 * `runFlashWithTransferRetry`). Only acted on once the flash bytes completed.
 */
function isPostFlashReinitRace(err: unknown): boolean {
  const msg = (err as Error)?.message ?? '';
  return /transfer\s+wait/i.test(msg) && /target busy/i.test(msg);
}

/**
 * Recover the USB connection after a full flash whose post-flash SWD reinit
 * raced the reboot (see `flashCalliopeViaUsb`'s catch). Bounces the *same*
 * connection instance — disconnect, wait for the freshly flashed board to
 * finish booting, reconnect — WITHOUT clearing `usbConn`, so the serial-
 * listener registry survives and the flash's `finally` re-arms serial on the
 * healed handle (a manual Cancel does `clearUsbConn`, which wipes the registry
 * and needs the higher layers to re-subscribe; the in-place bounce doesn't).
 * The board reboots in well under 2 s, but the exact time varies, so retry
 * across a few settle windows; each `c.connect()` re-runs SWD reinit and only
 * succeeds once the target is actually up. Returns true when Connected.
 */
async function recoverUsbAfterFlashReboot(c: MicrobitUSBConnection, name: string): Promise<boolean> {
  // Suppress the reboot-churn background-error toasts during the bounce.
  markExpectedReboot(30_000);
  updateState((s) => ({ ...s, flashPhase: 'reboot', flashProgress: undefined }));
  const settleMs = [1200, 1200, 1800, 2500];
  for (const settle of settleMs) {
    await new Promise((r) => setTimeout(r, settle));
    // Unplugged during the reboot — nothing to bounce; reconnecting needs the
    // device back (daemon) or a click.
    if (!c.getDevice()) return false;
    try { await c.disconnect(); } catch { /* transport already closed by the failed reinit — ignore */ }
    try {
      await c.connect();
      await waitForUsbConnected(c);
      appendLog({ direction: 'info', text: `USB reconnected after flash (${name})` });
      return true;
    } catch (e) {
      appendLog({ direction: 'info', text: `Post-flash USB reconnect not ready yet: ${(e as Error).message}` });
    }
  }
  return false;
}

// Single-flight guard for the DAPLink target-reset silent resume and for the
// reopen after a USB fault (recoverDaplinkSerial).
let daplinkResumeActive = false;

// ---- Reopen after a USB fault, replug hint for a hung DAPLink ---------------
// See daplink-watch.ts for the two faults and the timings.

const transferWatch = new UsbTransferWatch();
const reopenPolicy = new DaplinkReopenPolicy();
const watchedDevices = new WeakSet<object>();
/** Set by backgrounderror, consumed by the `serialreset` right after it. */
let serialTransferError = false;
/** While true, the status listener hides upstream's Disconnected/Connecting. */
let quietBounce = false;
const DAPLINK_WATCHDOG_MS = 500;

type UsbTransferFn = (...args: unknown[]) => Promise<unknown>;

/**
 * Wrap the WebUSB device's transfers (once per device) so `transferWatch`
 * knows what is in flight. Bulk transfers carry CMSIS-DAP v2 (mini 3), control
 * transfers the HID CMSIS-DAP v1 of older DAPLinks.
 */
function watchUsbTransfers(device: USBDevice | undefined): void {
  if (!device || watchedDevices.has(device)) return;
  watchedDevices.add(device);
  const d = device as unknown as Record<string, UsbTransferFn>;
  for (const name of ['transferIn', 'transferOut', 'controlTransferIn', 'controlTransferOut']) {
    const orig = d[name];
    if (typeof orig !== 'function') continue;
    d[name] = (...args: unknown[]) => {
      const id = transferWatch.begin(Date.now());
      return orig.apply(device, args).finally(() => transferWatch.end(id));
    };
  }
}

/**
 * Every `DAPLINK_WATCHDOG_MS` while connected: a USB transfer pending longer
 * than `DAP_REPLY_TIMEOUT_MS` means the DAPLink stopped answering. Upstream's
 * polling loop would wait in it forever, the mini still shown as connected.
 */
function startDaplinkWatchdog(c: MicrobitUSBConnection): void {
  const timer = setInterval(() => {
    if (usbConn !== c) {
      clearInterval(timer);
      return;
    }
    if (daplinkResumeActive || c.status !== ConnectionStatus.Connected) return;
    const s = getState();
    if (s.flashInProgress || s.flashTransport === 'usb' || s.usbStatus !== 'connected') return;
    const now = Date.now();
    if (!transferWatch.isHung(now)) return;
    appendLog({ direction: 'info', text: `DAPLink has not answered a USB transfer for ${transferWatch.stalledFor(now)} ms` });
    void recoverDaplinkSerial(c, 'no reply from the DAPLink');
  }, DAPLINK_WATCHDOG_MS);
  (timer as { unref?: () => void }).unref?.();
}

/**
 * Close and reopen the DAPLink after a USB fault, hidden from the UI, so
 * serial polling resumes within a few hundred ms. A reopen that fails, or too
 * many of them, ends in the replug hint.
 */
async function recoverDaplinkSerial(c: MicrobitUSBConnection, reason: string): Promise<void> {
  if (daplinkResumeActive) return;
  const s = getState();
  if (s.userDisconnectedUsb || s.flashInProgress || s.flashTransport === 'usb') return;
  const device = c.getDevice();
  if (!device || c.status !== ConnectionStatus.Connected) return;
  if (reopenPolicy.noteFault(Date.now()) === 'replug') {
    await declareDaplinkHung(c, `${reason}, after repeated reopens`);
    return;
  }
  daplinkResumeActive = true;
  quietBounce = true;
  // Keep the other DAP users (Jacdac, Blocks-DAP, IoT loops) off the bus, and
  // let what they have in flight finish: closing the device under a pending
  // transfer can leave the DAPLink unanswering until it is replugged. A hung
  // transfer never finishes; closing is the only way to cancel it.
  pauseJacdacExchange();
  pauseBlocksDapExchange();
  pauseIotExchange();
  const t0 = Date.now();
  let ok = false;
  try {
    await new Promise((r) => setTimeout(r, DAPLINK_REOPEN_SETTLE_MS));
    if (!transferWatch.isHung(Date.now())) {
      while (transferWatch.pendingCount > 0 && Date.now() - t0 < DAPLINK_IDLE_WAIT_MS) {
        await new Promise((r) => setTimeout(r, 2));
      }
    }
    const result = await whileAnswering(reopenDaplink(c, device), transferWatch, DAPLINK_REOPEN_TIMEOUT_MS);
    ok = result === true && c.status === ConnectionStatus.Connected;
  } catch (e) {
    appendLog({ direction: 'info', text: `DAPLink reopen failed: ${(e as Error).message}` });
  } finally {
    quietBounce = false;
    daplinkResumeActive = false;
    resumeJacdacExchange();
    resumeBlocksDapExchange();
    resumeIotExchange();
  }
  reopenPolicy.noteReopenResult(ok);
  if (ok) {
    // The new connection's ArmDebug starts without the old SWD session.
    reinitBlocksDapAfterFlash();
    reinitIotAfterFlash();
    appendLog({ direction: 'info', text: `USB serial resumed ${Date.now() - t0} ms after ${reason}` });
    return;
  }
  await declareDaplinkHung(c, `${reason}; reopening did not bring it back`);
}

/**
 * Closing the WebUSB device cancels whatever transfer still waits (a hung
 * transferIn included) and resets its endpoints. Upstream's disconnect then
 * skips DAP_Disconnect (device not open), and connect() opens it afresh and
 * restarts serial polling for the registered listeners.
 */
async function reopenDaplink(c: MicrobitUSBConnection, device: USBDevice): Promise<true> {
  try {
    await device.close();
  } catch (e) {
    appendLog({ direction: 'info', text: `DAPLink close before reopen: ${(e as Error).message} (${transferWatch.pendingCount} transfer(s) pending)` });
  }
  transferWatch.clear();
  try { await c.disconnect(); } catch { /* down already */ }
  await resyncDapResponses(device);
  await c.connect();
  return true;
}

const DAP_INFO = 0x00;
const DAP_INFO_FIRMWARE_VERSION = 0x04;

/**
 * Open the device and check that the DAPLink answers before upstream
 * reconnects: one DAP_Info round trip, which must come back within
 * `DAP_RESYNC_TIMEOUT_MS` (upstream's reconnect would wait 10 s). When the
 * failed transfer had already reached the DAPLink, its response is still
 * queued there (closing does not drop it), so read past it to our own;
 * upstream's connect drains such stale responses too, this only spares it
 * the work. Upstream's open then finds the device open and the interface
 * claimed.
 */
async function resyncDapResponses(device: USBDevice): Promise<void> {
  if (!device.opened) await device.open();
  if (device.configuration?.configurationValue !== 1) await device.selectConfiguration(1);
  const iface = device.configuration?.interfaces.find((i) =>
    i.alternates[0]?.interfaceClass === 0xff && i.alternates[0].endpoints.length > 0);
  // CMSIS-DAP v1 (HID, control transfers) has no bulk endpoints to resync.
  if (!iface) return;
  const eps = iface.alternates[0].endpoints;
  const epIn = eps.find((e) => e.direction === 'in');
  const epOut = eps.find((e) => e.direction === 'out');
  if (!epIn || !epOut) return;
  await device.claimInterface(iface.interfaceNumber);
  const cmd = new Uint8Array(64);
  cmd[0] = DAP_INFO;
  cmd[1] = DAP_INFO_FIRMWARE_VERSION;
  const resync = async (): Promise<number> => {
    await device.transferOut(epOut.endpointNumber, cmd);
    // At most one stale response sits in front of ours.
    for (let stale = 0; stale < 3; stale++) {
      const r = await device.transferIn(epIn.endpointNumber, 64);
      if (r.data && r.data.byteLength > 0 && r.data.getUint8(0) === DAP_INFO) return stale;
    }
    throw new Error('DAPLink responses out of step');
  };
  const result = await withDeadline(resync(), DAP_RESYNC_TIMEOUT_MS);
  if (result === 'timeout') throw new Error('DAPLink does not answer DAP_Info');
  if (result > 0) appendLog({ direction: 'info', text: `DAPLink: dropped ${result} stale response(s) before reconnecting` });
}

/** The DAPLink does not answer: say so and show the replug hint. */
async function declareDaplinkHung(c: MicrobitUSBConnection, reason: string): Promise<void> {
  appendLog({ direction: 'error', text: `DAPLink stopped answering over USB (${reason}): replug the Calliope mini` });
  // Unwind upstream: closing cancels its pending transfer, so its polling loop
  // and a reconnect still in flight end instead of waiting on a dead DAPLink.
  // The cancelled polling read's backgrounderror/serialreset are ours to ignore.
  daplinkResumeActive = true;
  quietBounce = true;
  try {
    try { await c.getDevice()?.close(); } catch { /* gone */ }
    transferWatch.clear();
    await withDeadline(c.disconnect(), 1_000);
  } finally {
    quietBounce = false;
    daplinkResumeActive = false;
  }
  updateState((st) => ({
    ...st,
    usbStatus: 'error',
    usbError: connectionError('usb-transfer-failed'),
  }));
  requireUsbReplug();
}

/**
 * Silently recover the DAPLink USB connection after a TARGET reset (the mini's
 * reset button). Mirrors web-serial.ts's `attemptSilentJlinkResume` for the
 * CMSIS-DAP path: on the lib's `serialreset` event, bounce the SAME
 * still-enumerated connection in place (disconnect → connect) so SWD + serial
 * rebuild with NO picker and NO user gesture. Because `c.getDevice()` is still
 * set, the lib's `connect()` takes its `device.reconnect()` branch.
 *
 * Guarded to fire only on a genuine unexpected drop: not during a user
 * disconnect, not during a USB flash (that path has its own recovery), and
 * only while the device is still enumerated and the lib still thinks it is
 * Connected. Rebuilds the Blocks-DAP session on success so live comms resume
 * on a fresh debug session rather than a stale ArmDebug handle.
 */
async function attemptSilentDaplinkResume(c: MicrobitUSBConnection): Promise<void> {
  if (daplinkResumeActive) return;
  const s = getState();
  if (s.userDisconnectedUsb) return;          // user asked to disconnect — don't fight it
  if (s.flashTransport === 'usb') return;      // flash owns recovery in its finally
  if (!c.getDevice()) return;                  // usb.disconnect fired → needs a gesture
  if (c.status !== ConnectionStatus.Connected) return;
  daplinkResumeActive = true;
  markExpectedReboot(15_000); // suppress reboot-churn toasts during the bounce
  try {
    const settleMs = [800, 1200, 1800, 2500];
    for (const settle of settleMs) {
      await new Promise((r) => setTimeout(r, settle));
      if (getState().userDisconnectedUsb) return;
      // An unplug breaks the serial loop too, so `serialreset` can fire just
      // before the lib's usb.disconnect wipes the device. Then this was no
      // target reset: leave the drop to the reconnect daemon (getDevices only)
      // and the "erneut verbinden" banner instead of bouncing a gone device.
      if (!c.getDevice()) {
        appendLog({ direction: 'info', text: 'USB device gone (unplugged) — not resuming; waiting for re-plug or "Verbinden"' });
        return;
      }
      try { await c.disconnect(); } catch { /* already down — about to reconnect */ }
      try {
        await c.connect();
        await waitForUsbConnected(c);
        // The target reset invalidated ArmDebug's cached SWD state — force the
        // Blocks-DAP and IoT loops to rebuild a fresh debug session, not resume
        // stale.
        reinitBlocksDapAfterFlash();
        reinitIotAfterFlash();
        appendLog({ direction: 'info', text: 'USB serial link resumed after target reset' });
        return;
      } catch (e) {
        appendLog({ direction: 'info', text: `Post-reset USB resume not ready yet: ${(e as Error).message}` });
      }
    }
    appendLog({ direction: 'info', text: 'USB did not resume after target reset — reconnect from the UI if needed' });
  } finally {
    daplinkResumeActive = false;
  }
}

/**
 * After a USB flash the Calliope reboots into the freshly-flashed app. If
 * that app is the blocks runtime, it auto-broadcasts STATE/MOTION
 * frames every ~40 ms — but only once the runtime's main loop is actually
 * running. Older blocks builds also wait for the first serial-write before
 * powering up notifications.
 *
 * `primeBlocksRuntimeProbe` is a best-effort kick to shorten the time between
 * "flash done" and "blocks runtime detected":
 *
 *  1. Wait briefly for the USB serial endpoint to re-enumerate after reboot.
 *  2. Send a single 'H\n' heartbeat. The blocks runtime intercepts H in its
 *     frame handler; non-blocks programs ignore it.
 *  3. Return — the auto-refresh hook in `program-type.ts` will pick up the
 *     frames from there.
 *
 * Safe to call when USB isn't connected (no-op). Never throws.
 */
export async function primeBlocksRuntimeProbe(): Promise<void> {
  const c = usbConn;
  if (!c) return;
  const isConnected = (): boolean => (c.status as ConnectionStatus) === ConnectionStatus.Connected;
  // Wait up to ~3 s for the post-flash device to come back. Calliope reboots
  // in well under 2 s once the flash completes; the lib's auto-reconnect
  // kicks the status back to Connected.
  const deadline = Date.now() + 3_000;
  while (!isConnected() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!isConnected()) return;
  try {
    await c.serialWrite('H\n');
    appendLog({ direction: 'info', text: 'Blocks-runtime probe primed (H over USB)' });
  } catch {
    /* ignore — best-effort */
  }
}

export async function disconnectUsb(): Promise<void> {
  if (!usbConn) return;
  const t = new Promise<void>((res) => setTimeout(res, 2000));
  try { await Promise.race([usbConn.disconnect(), t]); } catch { /* ignore */ }
}

/**
 * Revoke WebUSB permission for every authorized Calliope DAPLink. Mirrors
 * `forgetAllBleDevices` in ble.ts. Without this, the browser keeps the device
 * permission and `tryAutoReconnectUsb` silently re-connects on the next page
 * load — even after the user explicitly clicked "Trennen & vergessen".
 *
 * Upstream's `MicrobitUSBConnection.clearDevice` only clears its internal
 * cache; it never calls `USBDevice.forget()`, which is what actually revokes
 * the WebUSB permission. We call both: upstream for its bookkeeping, then
 * the per-device `forget()` to clear the browser permission.
 */
export async function forgetAllUsbDevices(): Promise<void> {
  if (usbConn) {
    try { await usbConn.clearDevice(); } catch { /* ignore */ }
  }
  if (typeof navigator === 'undefined' || !('usb' in navigator)) return;
  try {
    const nav = navigator as unknown as {
      usb: { getDevices(): Promise<{ vendorId: number; productId: number; forget?: () => Promise<void> }[]> };
    };
    const devices = await nav.usb.getDevices();
    let forgotAny = false;
    for (const d of devices) {
      // Forget both the standard DAPLink (CMSIS-DAP flash path) AND any SEGGER
      // J-Link OB unit (Calliope Mini 2 interface chip, VID 0x1366). Without
      // the J-Link case a paired Mini 2 keeps getting auto-attempted after the
      // user clicked "Trennen & vergessen". The VID 0x1366 match covers every
      // PID the J-Link picker (SEGGER_USB_FILTERS) can authorize, since they
      // all share that vendor id.
      const isDapLink = d.vendorId === 0x0d28 && d.productId === 0x0204;
      const isJLink = d.vendorId === SEGGER_JLINK_VENDOR_ID;
      if (!isJLink && !isDapLink) continue;
      if (typeof d.forget === 'function') {
        try { await d.forget(); forgotAny = true; } catch { /* ignore */ }
      }
    }
    // On Windows the kernel needs a moment after `forget()` before it
    // accepts a fresh `requestDevice` for the same VID/PID. Without this
    // settle, the next user-initiated Connect can hit a "device not
    // selected" or stale-handle error.
    if (forgotAny) await new Promise((r) => setTimeout(r, 800));
  } catch { /* ignore */ }
}

/**
 * After the user picks a device in the "Verbinden" picker, forget every OTHER
 * authorized Calliope USB device so exactly the picked one remains granted.
 *
 * Why: the connection is opened with `DeviceSelectionMode.UseAnyAllowed`, which
 * connects to the FIRST authorized device — so with two Calliopes ever picked,
 * "Verbinden" could silently reconnect the wrong one (the switch-devices bug).
 * Pruning to the picked device makes UseAnyAllowed deterministic. The picked
 * device is NOT forgotten, so its handle stays valid (no replug); the others
 * were not connected, so forgetting them is harmless — they re-appear in the
 * next picker. This keeps the UX at just "Verbinden" + "Trennen": one picker
 * both connects and switches, with no separate "forget"/"other device" button.
 */
export async function forgetOtherUsbDevices(picked: unknown): Promise<void> {
  if (typeof navigator === 'undefined' || !('usb' in navigator)) return;
  const pickedSerial = (picked as { serialNumber?: string })?.serialNumber;
  try {
    const nav = navigator as unknown as {
      usb: { getDevices(): Promise<{ vendorId: number; productId: number; serialNumber?: string; forget?: () => Promise<void> }[]> };
    };
    const devices = await nav.usb.getDevices();
    for (const d of devices) {
      const isDapLink = d.vendorId === 0x0d28 && d.productId === 0x0204;
      const isJLink = d.vendorId === SEGGER_JLINK_VENDOR_ID;
      if (!isJLink && !isDapLink) continue;
      // Keep the just-picked device (match by serial when available, else by
      // object identity) — forget the rest.
      if (d === picked || (pickedSerial && d.serialNumber === pickedSerial)) continue;
      if (typeof d.forget === 'function') {
        try { await d.forget(); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}
