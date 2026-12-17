/// <reference types="web-bluetooth" />
import {
  ConnectionStatus,
  DeviceError,
  ProgressStage,
} from '@microbit/microbit-connection';
import {
  createBluetoothConnection,
  type MicrobitBluetoothConnection,
} from '@microbit/microbit-connection/bluetooth';
import {
  updateState,
  getState,
  SUPPORT,
  type CalliopeStatus,
} from './state';
import { connectGattStable } from './gatt-connect';
import { appendLog } from './log';
import { stripMakeCodeMetadata } from './helpers';
import { startHeartbeat, stopHeartbeat } from './serial';
import {
  flashOverBluetoothWeb,
  BluetoothPartialFlashDalMismatchError,
  BluetoothPartialFlashInvalidHexError,
  BluetoothPartialFlashServiceMissingError,
  BluetoothPartialFlashStaleLayoutError,
} from './ble-flash-web';
import {
  flashOverNordicDfuWeb,
  BluetoothDfuFailedError,
  BluetoothDfuServiceMissingError,
  type BluetoothDfuPhase,
} from './ble-dfu-web';
import { flashOverLegacyDfuWeb } from './ble-legacy-dfu-web';
import { extractFriendlyName, friendlyNameFromDeviceId } from './friendly-name';
import {
  classifyBleError,
  connectionError,
  connectionErrorMessage,
  isExpectedRebootWindow,
  type ConnectionError,
} from './connection-errors';
import { classifyBleSessionFromDevice, boardVersionFromServices, type BleSessionClassification } from './ble-state';
import {
  chooseBleDfuRoute,
  DFU_ROUTE_SERVICES,
  tagDfuFamily,
  type BleDfuFamily,
} from './ble-dfu-route';
import { augmentRequestDeviceOptions } from './ble-request-options';
import type { CalliopeVersion } from './helpers';
import { isChooserBlocked, chooserBlockedError, withChooserBlocked } from './chooser-gate';

// Standard Bluetooth SIG Device Information Service — every micro:bit /
// Calliope firmware exposes it. The Serial Number string characteristic
// (0x2A25) is the firmware's `getSerial()` output: decimal representation
// of `target_get_serial()` = `((uint64_t)FICR.DEVICEID[1] << 32) |
// FICR.DEVICEID[0]`. Parse it, take the upper 32 bits, run the same
// algorithm the firmware uses (`microbit_friendly_name`).
const BLE_DIS_SERVICE_UUID = 0x180a;
const BLE_DIS_SERIAL_NUMBER_CHAR_UUID = 0x2a25;

/**
 * Derive the 5-letter friendly name from the standard Device Information
 * Service's Serial Number characteristic. Silently returns `undefined`
 * on any failure — falling back to whatever the GAP name regex found.
 */
async function readFriendlyNameViaGatt(c: MicrobitBluetoothConnection): Promise<string | undefined> {
  const device = await getBleDevice(c);
  if (!device?.gatt?.connected) return undefined;
  try {
    const service = await device.gatt.getPrimaryService(BLE_DIS_SERVICE_UUID);
    const char = await service.getCharacteristic(BLE_DIS_SERIAL_NUMBER_CHAR_UUID);
    const v = await char.readValue();
    const serialStr = new TextDecoder().decode(v).trim();
    if (!/^\d+$/.test(serialStr)) return undefined;
    // `target_get_serial()` is 64-bit; only the upper 32 bits
    // (`FICR.DEVICEID[1]`) feed the friendly-name algorithm.
    const serial64 = BigInt(serialStr);
    const deviceId = Number(serial64 >> 32n) >>> 0;
    if (deviceId === 0) return undefined;
    return friendlyNameFromDeviceId(deviceId);
  } catch {
    return undefined;
  }
}

// ---- Module state -----------------------------------------------------------

let bleConn: MicrobitBluetoothConnection | null = null;
let bleInitPromise: Promise<MicrobitBluetoothConnection> | null = null;
let bleRxBuffer = '';

const bleLineSubs = new Set<(line: string) => void>();

export function getBleConn(): MicrobitBluetoothConnection | null { return bleConn; }

/**
 * Pull the underlying `BluetoothDevice` (web) / `BleDevice` (capacitor
 * native) out of the lib's private state. Upstream doesn't expose the
 * device through its public interface; the field name has been stable
 * from 1.0.0-beta.* through 1.0.3. If/when upstream adds a public
 * getter, replace this cast with the proper call.
 *
 * We need access to the underlying device to run our own BLE flash
 * implementation (see ble-flash-web.ts) — upstream's `connection.flash()`
 * doesn't work reliably on Web Bluetooth, but our port of the fork's
 * `flashOverBluetooth` does.
 */
type AnyBleDevice = { name?: string; deviceId?: string } & Partial<BluetoothDevice>;
function getRawBleDevice(c: MicrobitBluetoothConnection): AnyBleDevice | undefined {
  const wrapper = (c as unknown as {
    device?: { bleDevice?: AnyBleDevice };
    bleDevice?: AnyBleDevice;
  });
  return wrapper.bleDevice ?? wrapper.device?.bleDevice;
}
function getBleDeviceName(c: MicrobitBluetoothConnection): string | undefined {
  const dev = getRawBleDevice(c);
  return dev?.name ?? dev?.deviceId;
}

// ---- BluetoothDevice tracking ----------------------------------------------
//
// Capacitor's BleClient stores the real `BluetoothDevice` in a private
// `deviceMap` keyed by `device.id`, and only exposes a `BleDevice` wrapper
// publicly. Our flash code needs the real `BluetoothDevice` to drive GATT
// directly. On Chrome variants where `navigator.bluetooth.getDevices()` is
// available we can look it up by id; in older/restricted builds it isn't.
//
// To always have access, we transparently intercept
// `navigator.bluetooth.requestDevice` on module load and keep our own
// `Map<id, BluetoothDevice>`. Same id semantics Capacitor uses internally,
// so a `BleDevice.deviceId` always finds its `BluetoothDevice`.
const trackedDevices = new Map<string, BluetoothDevice>();

/**
 * State patch for the hardware version that a BLE service fingerprint gives
 * (boardVersionFromServices): legacy DFU ⇒ V1-class DAL, i.e. Mini 1 OR 2;
 * Nordic Secure DFU or partial-flash ⇒ V2-class Mini 3. Mini 1 and Mini 2 are
 * indistinguishable over BLE — identical service set, confirmed against the
 * shipping Android app which lumps them into one class too — so a DAL device
 * on BLE is reported as 'V2' (the supported Mini 2). Mini 1 is only ever
 * singled out as unsupported over USB (DAPLink). Leaves the captured version
 * untouched when the services don't fingerprint (`bv` undefined) — never guess.
 */
function versionPatchFromServices(
  bv: 'V1' | 'V2' | undefined,
  s: ReturnType<typeof getState>,
): Partial<ReturnType<typeof getState>> {
  if (!bv) return {};
  // The BLE DAL verdict ('V2' for any Mini 1/2) is a GUESS — never let it
  // overwrite an already-settled V1/V2: a USB-side detection (DAPLink
  // productName, J-Link pick) or the user's answer to the RAM-fit modal
  // (flash.ts confirmRamFitForBleFlash), both of which clear versionAmbiguous.
  // E.g. a Mini 1 confirmed over DAPLink — or declared by the user — must not
  // flip back to ambiguous 'V2' on a BLE (re)connect. The Mini-3 verdict
  // (bv === 'V2' → V3) is itself definitive and always applies.
  const alreadySettled =
    !s.versionAmbiguous && (s.calliopeVersion === 'V1' || s.calliopeVersion === 'V2');
  if (alreadySettled && bv === 'V1') return { boardVersion: bv };
  return {
    boardVersion: bv,
    // BoardVersion 'V2' = Mini 3 → CalliopeVersion 'V3'; 'V1' =
    // DAL (Mini 1/2 over BLE) → 'V2' (treated as the supported Mini 2).
    calliopeVersion: (bv === 'V2' ? 'V3' : 'V2') as CalliopeVersion,
    // The DAL verdict can't tell Mini 1 and 2 apart — flag the
    // guess so the UI can render "V1/V2". Mini 3 is definitive.
    versionAmbiguous: bv !== 'V2',
  };
}

let requestDeviceInterceptInstalled = false;
function installRequestDeviceIntercept(): void {
  if (requestDeviceInterceptInstalled) return;
  if (typeof navigator === 'undefined' || !navigator.bluetooth) return;
  requestDeviceInterceptInstalled = true;
  const bt = navigator.bluetooth as unknown as {
    requestDevice: (opts: unknown) => Promise<BluetoothDevice>;
  };
  const orig = bt.requestDevice.bind(navigator.bluetooth);
  bt.requestDevice = async (opts: unknown) => {
    // Refuse to open the native chooser during a silent/background reconnect
    // (see chooser-gate.ts). Without this, a daemon backoff tick that lands
    // inside a recent click's transient-activation window pops the OS pairing
    // dialog on an unrelated page (observed on /create after leaving a room).
    if (isChooserBlocked()) throw chooserBlockedError();
    const augmented = augmentRequestDeviceOptions(opts);
    const d = await orig(augmented);
    if (d && d.id) trackedDevices.set(d.id, d);
    return d;
  };
}
// Install eagerly so the first connect()'s requestDevice call gets captured.
installRequestDeviceIntercept();
/**
 * Locate the real `BluetoothDevice` upstream is using. Upstream stores a
 * Capacitor `BleDevice` (a plain `{deviceId, name}` wrapper) on the
 * connection, not the underlying `BluetoothDevice` — the real one lives
 * inside Capacitor's plugin's internal `deviceMap`. We look it up via
 * `navigator.bluetooth.getDevices()`, which lists every already-permitted
 * `BluetoothDevice` for this origin, then match by id.
 */
async function getBleDevice(
  c: MicrobitBluetoothConnection,
): Promise<BluetoothDevice | undefined> {
  const dev = getRawBleDevice(c);
  if (!dev) return undefined;
  // Defensive: if upstream ever changes to store the raw BluetoothDevice
  // directly, take the fast path.
  if ('gatt' in dev) return dev as BluetoothDevice;
  const deviceId = (dev as { deviceId?: string }).deviceId;
  if (!deviceId) return undefined;
  // Primary path: our own requestDevice intercept tracks every device the
  // lib has connected to in this session.
  const tracked = trackedDevices.get(deviceId);
  if (tracked) return tracked;
  // Fallback: try navigator.bluetooth.getDevices() if Chrome exposes it
  // (Chrome flag `enable-experimental-web-platform-features` in some
  // builds). Without it, the intercept is the only path.
  const bt = navigator.bluetooth as unknown as {
    getDevices?: () => Promise<BluetoothDevice[]>;
  };
  if (bt.getDevices) {
    try {
      const all = await bt.getDevices();
      const found = all.find((d) => (d as unknown as { id?: string }).id === deviceId);
      if (found) {
        trackedDevices.set(deviceId, found);
        return found;
      }
    } catch { /* ignore */ }
  }
  return undefined;
}

export function clearBleConn(): void {
  bleConn = null;
  bleInitPromise = null;
}

/**
 * Return the raw `BluetoothDevice` for the currently-connected Calliope, or
 * null if BLE isn't connected. Exposed so embedders can drive GATT services
 * directly (e.g. the Blocks service over the same connection used
 * for flashing) without opening a second `requestDevice` prompt.
 */
export async function getConnectedBleDevice(): Promise<BluetoothDevice | null> {
  if (bleConn) {
    const dev = await getBleDevice(bleConn);
    if (dev) return dev;
  }
  return null;
}

export function addBleLineSubscriber(cb: (line: string) => void): () => void {
  bleLineSubs.add(cb);
  return () => { bleLineSubs.delete(cb); };
}

const bleRawSubs = new Set<(chunk: string) => void>();

/**
 * Subscribe to raw decoded UART chunks (no line buffering). For consumers
 * that need character-level data — typically the MicroPython REPL.
 */
export function addBleRawSubscriber(cb: (chunk: string) => void): () => void {
  bleRawSubs.add(cb);
  return () => { bleRawSubs.delete(cb); };
}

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
      return 'disconnected';
    default:
      return 'unknown';
  }
}

// ---- BLE serial write -------------------------------------------------------

const textEncoder = new TextEncoder();

export async function bleSerialWrite(line: string): Promise<void> {
  if (!bleConn || bleConn.status !== ConnectionStatus.Connected) return;
  // Upstream `uartWrite` accepts a Uint8Array. The lib chunks for us.
  await bleConn.uartWrite(textEncoder.encode(line));
}

// ---- Connection wrapper -----------------------------------------------------

export async function getBleConnection(): Promise<MicrobitBluetoothConnection> {
  if (bleConn) return bleConn;
  if (bleInitPromise) return bleInitPromise;
  if (typeof navigator === 'undefined' || !('bluetooth' in navigator)) {
    updateState((s) => ({ ...s, bleStatus: 'unsupported' }));
    throw new DeviceError({ code: 'unsupported', message: 'Web Bluetooth not supported in this browser' });
  }
  bleInitPromise = (async () => {
    const c = createBluetoothConnection();
    await c.initialize();
    c.addEventListener('status', (ev) => {
      const mapped = mapStatus(ev.status);
      // During an in-flight BLE flash, ignore non-connected transitions so a
      // transient device-side drop doesn't crater state.
      if (getState().flashTransport === 'ble' && mapped !== 'connected') return;
      if (mapped === 'connected') {
        // The library holds the link now: a bootloader session the widget
        // held on its own (see adoptBleBootloaderSession) is over.
        releaseAdoptedBootloader();
        startHeartbeat();
        appendLog({ direction: 'info', text: 'Connected (BLE)' });
        // With open-mode firmware, a successful `gatt.connect()` means we
        // can immediately use every characteristic — there's no SMP gate
        // to wait on. Mark capabilities optimistically; the classifier
        // below will downgrade if the device turns out to be in DfuTarg.
        const name = getBleDeviceName(c);
        // Hardware version is derived authoritatively from the GATT service
        // fingerprint by the classifier below (boardVersionFromServices) — the
        // same signal the native apps use. We deliberately do NOT seed it from
        // the upstream name-based getBoardVersion(), which defaults any
        // "Calliope mini" to V2 and so mislabels Mini 1/2 as a Mini 3. Keep
        // whatever USB (or a prior session) captured until the fingerprint
        // resolves a few hundred ms later.
        //
        // BLE name only carries the friendly suffix when the OS cached it
        // during a prior pairing operation. Often it's just "Calliope mini" —
        // the regex then returns undefined and we keep the existing friendlyName.
        const friendly = extractFriendlyName(name);
        updateState((s) => ({
          ...s,
          bleStatus: 'connected',
          bleError: undefined,
          bleDeviceName: name ?? s.bleDeviceName,
          friendlyName: friendly ?? s.friendlyName,
          bleCanCommunicate: true,
          bleCanFlash: true,
          bleHasPermission: true,
          userDisconnectedBle: false,
          connectedAt: Date.now(),
        }));
        // Background: query the CODAL DeviceInfo characteristic for the
        // canonical device id. More reliable than the GAP name, which only
        // carries the [tipov] suffix when the OS cached it during pairing
        // mode. Falls through silently on older firmware that doesn't
        // expose DeviceInfo yet — extractFriendlyName has already done
        // what it can with the advertised name.
        void readFriendlyNameViaGatt(c).then((g) => {
          if (g) updateState((s) => ({ ...s, friendlyName: g }));
        });
        // Background: enumerate the GATT services and classify the session.
        // `getPrimaryServices()` is read-only and does NOT trigger SMP, so
        // this is safe to run on every connect (including auto-reconnects
        // after a flash reboot). Result flows into `state.bleSessionKind`
        // and downgrades `bleCanFlash` when we can tell the bond isn't
        // there — without that the UI optimistically claims "ready" until
        // the user's first encrypted op fails.
        void (async () => {
          try {
            const device = await getBleDevice(c);
            if (!device) return;
            // Small delay so the lib's own GATT discovery finishes first.
            // Otherwise getPrimaryServices() can race and return an empty
            // list on slower Windows BT stacks.
            await new Promise((r) => setTimeout(r, 250));
            const result = await classifyBleSessionFromDevice(device);
            const summary = result.services
              .map((u) => u.length === 36 ? u.slice(0, 8) : u)
              .join(', ');
            appendLog({
              direction: 'info',
              text: `BLE state: ${result.kind} — ${result.reason}; services=[${summary}]`,
            });
            // Authoritative hardware-version verdict from the service set
            // (see versionPatchFromServices).
            const bv = boardVersionFromServices(result.services);
            if (bv) {
              appendLog({
                direction: 'info',
                text: `BLE hardware: ${bv === 'V2' ? 'Mini 3 (V2-class)' : 'Mini 2 (DAL/V1-class, BLE)'} (service fingerprint)`,
              });
            }
            updateState((s) => {
              const patch = versionPatchFromServices(bv, s);
              if (s.flashTransport === 'ble') return { ...s, ...patch, bleSessionKind: result.kind };
              // 'dfu-bootloader' is the one classification that downgrades
              // capabilities: the bootloader doesn't host UART or
              // partial-flash, so neither comms nor partial-flash work
              // until the device reboots back into app mode.
              if (result.kind === 'dfu-bootloader') {
                return {
                  ...s,
                  ...patch,
                  bleSessionKind: 'dfu-bootloader',
                  bleCanFlash: false,
                  bleCanCommunicate: false,
                  bleError: connectionError('ble-dfu-bootloader'),
                };
              }
              return { ...s, ...patch, bleSessionKind: result.kind };
            });
          } catch (err) {
            appendLog({
              direction: 'info',
              text: `BLE classify failed: ${(err as Error)?.message ?? err}`,
            });
          }
        })();
      } else {
        updateState((s) => ({
          ...s,
          bleStatus: mapped,
          bleCanCommunicate: false,
          bleCanFlash: false,
          bleSessionKind: undefined,
        }));
        if (getState().usbStatus !== 'connected') stopHeartbeat();
        if (mapped === 'disconnected') appendLog({ direction: 'info', text: 'Disconnected (BLE)' });
      }
    });
    c.addEventListener('backgrounderror', (ev) => {
      const msg = ev.error.message;
      // During an expected device reboot (post-flash, DFU enter) the GATT
      // drops as part of normal operation. Log it as info so power-users
      // still see it in the comms panel, but don't promote it to an error.
      if (isExpectedRebootWindow()) {
        appendLog({ direction: 'info', text: `BLE background (expected reboot): ${msg}` });
        return;
      }
      const classified = classifyBleError(ev.error);
      if (classified.kind === 'aborted') return;
      updateState((s) => ({
        ...s,
        bleStatus: 'error',
        bleError: classified.error,
      }));
      appendLog({ direction: 'error', text: msg });
    });
    // UART data — upstream gives us a Uint8Array per notification. Buffer and
    // split into newline-terminated lines, same as USB.
    c.addEventListener('uartdata', (data) => {
      const chunk = new TextDecoder().decode(data.value);
      // Raw subscribers (e.g. MicroPython REPL) want every byte as it arrives,
      // even partial-line chunks.
      bleRawSubs.forEach((cb) => { try { cb(chunk); } catch { /* ignore */ } });
      // Line subscribers and the rx log still split on '\n'.
      bleRxBuffer += chunk;
      let idx: number;
      while ((idx = bleRxBuffer.indexOf('\n')) >= 0) {
        const line = bleRxBuffer.slice(0, idx).replace(/\r$/, '');
        bleRxBuffer = bleRxBuffer.slice(idx + 1);
        if (!line) continue;
        appendLog({ direction: 'rx', text: line });
        bleLineSubs.forEach((cb) => { try { cb(line); } catch { /* ignore */ } });
      }
    });
    bleConn = c;
    return c;
  })();
  return bleInitPromise;
}

// ---- Capability probes ------------------------------------------------------

// ---- Flash via BLE ----------------------------------------------------------
//
// BLE flash routing is driven by GATT SERVICE PRESENCE, not a stored chip
// version — over BLE alone Mini 1/2 (nRF51/DAL) can't be told apart from each
// other, and the version may not be known yet:
//
//   1. Partial flash first (CODAL partial-flashing service e97dd91d) — fast
//      path for MakeCode/MicroPython app updates. Any failure falls through to:
//   2. Full DFU, chosen by service:
//        - legacy DFU-Control e95d93b0 present  → mini v1/v2 legacy Nordic DFU
//          (flashOverLegacyDfuWeb, re-based service e95d1530)
//        - else                                 → mini v3 Nordic Secure DFU
//          (flashOverNordicDfuWeb, buttonless 8EC9…)
//
// The same e95d93b0-vs-absent signal also feeds boardVersionFromServices()
// (ble-state.ts), which surfaces the version for the UI.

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

export async function flashCalliopeViaBle(hex: string, name: string): Promise<void> {
  if (!SUPPORT.ble) {
    updateState((s) => ({ ...s, bleStatus: 'error', bleError: connectionError('ble-unsupported') }));
    return;
  }
  let c: MicrobitBluetoothConnection;
  try {
    c = await getBleConnection();
  } catch (err) {
    updateState((s) => ({ ...s, bleStatus: 'error', bleError: connectionErrorMessage('ble', (err as Error).message) ?? connectionError('ble-unknown') }));
    return;
  }
  const device = await getBleDevice(c);
  if (!device) {
    // Upstream's `BluetoothConnection` wrapper still reports `connected`
    // but we can't resolve the underlying `BluetoothDevice` — usually a
    // stale-tracking situation (HMR wiped our `trackedDevices` map while
    // the upstream wrapper kept a reference to the old `BleDevice`).
    // Throw rather than silently returning so the dispatcher can either
    // try DFU (which will hit the same problem and fall through to USB)
    // or surface the failure to the user with a real action they can take.
    throw new Error('BLE-Gerät nicht zugänglich — bitte erneut verbinden.');
  }

  updateState((s) => ({
    ...s,
    flashTransport: 'ble',
    flashProgress: undefined,
    flashPhase: 'check',
    flashPartial: true,
    bleError: undefined,
    lastFlashName: name,
  }));
  const cleanHex = stripMakeCodeMetadata(hex);
  appendLog({
    direction: 'info',
    text: `Flashing via BLE "${name}" (${Math.round(cleanHex.length / 1024)} KB)`,
  });

  try {
    await flashOverBluetoothWeb({
      device,
      hex: cleanHex,
      onPhase: (phase) => {
        // Map the port's phases onto our 5-state UI flash phase. The phase
        // names are the fork's; the right-hand side matches what our UI
        // already knows how to render.
        const uiPhase = phase === 'flashing' ? 'flashing'
          : phase === 'finalising' ? 'finalising'
          : phase === 'reconnecting' ? 'prepare'
          : (phase === 'pairing-mode-switch' || phase === 'refreshing') ? 'reboot'
          : 'check';
        updateState((s) => ({ ...s, flashPhase: uiPhase }));
      },
      onProgress: (p) => {
        // The port emits combined 0..1 progress across all phases. Only
        // surface a percentage once we're actually flashing — let the
        // pre-flash UI use its indeterminate spinner instead.
        applyFlashProgress(ProgressStage.PartialFlashing, p);
      },
    });
    updateState((s) => ({
      ...s,
      flashTransport: undefined,
      flashProgress: undefined,
      flashPhase: undefined,
      flashPartial: undefined,
      lastFlashAt: Date.now(),
    }));
    appendLog({ direction: 'info', text: `Flash finished: ${name}` });
    // The Calliope rebooted into application mode and dropped the GATT —
    // upstream's connection wrapper will see Disconnected. The status
    // listener handles that.
  } catch (err) {
    // DAL mismatch is recoverable via USB — propagate so the dispatcher in
    // flash.ts can fall back to USB without showing a hard error. Leave
    // `bleCanFlash` true: a successful USB flash will bring the device's
    // DAL in line with the hex, so the very next BLE flash will probably
    // succeed. Sticky `false` would otherwise force every later flash
    // through USB until the user manually disconnects, plus mis-fire the
    // "needs OS pairing" modal even though pairing is fine.
    if (err instanceof BluetoothPartialFlashDalMismatchError ||
        err instanceof BluetoothPartialFlashServiceMissingError ||
        err instanceof BluetoothPartialFlashInvalidHexError) {
      // All three mean partial flash is impossible, but a full BLE flash
      // via Nordic DFU still works:
      //  - DAL mismatch / service missing: typical after a failed or
      //    interrupted DFU left the device in a non-MakeCode state where
      //    the partial-flashing service isn't advertised.
      //  - Invalid hex: the image isn't MakeCode-shaped (e.g. a
      //    MicroPython firmware build — no end-of-app marker). The iOS
      //    and Android Calliope apps take the same path: Nordic DFU for
      //    anything that isn't a MakeCode partial-flash payload.
      // Reset flash state and let the dispatcher decide whether to try
      // DFU (or USB) next.
      updateState((s) => ({
        ...s,
        flashTransport: undefined,
        flashProgress: undefined,
        flashPhase: undefined,
        flashPartial: undefined,
      }));
      const reason = err instanceof BluetoothPartialFlashStaleLayoutError
        ? err.message
        : err instanceof BluetoothPartialFlashDalMismatchError
        ? 'DAL mismatch'
        : err instanceof BluetoothPartialFlashInvalidHexError
        ? 'no MakeCode marker (non-MakeCode hex)'
        : err.message;
      appendLog({ direction: 'info', text: `BLE partial flash impossible (${reason})` });
      throw err;
    }
    // Transient BLE error (Chrome's GATT cache went stale after a few
    // seconds idle, characteristic write rejected, link dropped, etc).
    // Update UI/log state, then RE-THROW so flashOverBle's catch can try
    // the DFU fallback. Without the throw, flashOverBle thinks partial
    // flash succeeded and the dispatcher records ok=true for a flash
    // that never wrote a byte.
    handleBleFlashError(err);
    throw err;
  }
}

/**
 * Full BLE flash via Nordic Secure DFU. Used as a fallback when partial
 * flashing reports a DAL mismatch — the runtime on the device is too
 * different from the hex's expected runtime for partial flashing to work,
 * but a full re-flash via the bootloader still succeeds (this is what the
 * iOS / Android Calliope apps do via the native Nordic DFU library).
 *
 * Returns normally on success — caller is responsible for the post-flash
 * BLE auto-reconnect (the device reboots into the freshly-flashed app and
 * the GATT drops, same as after a partial flash).
 *
 * Throws {@link BluetoothDfuFailedError} on protocol failure or
 * {@link BluetoothDfuServiceMissingError} if the device isn't exposing the
 * Nordic DFU service at all. Both are recoverable by the caller; the
 * dispatcher falls back to USB. Every error thrown once a DFU path was chosen
 * carries that path's family (`dfuFamilyOf` in ble-dfu-route.ts).
 *
 * `resume`: the family of a DFU that dropped half-way. The mini then sits in
 * that family's bootloader, and the flash goes straight back to it on the same
 * device handle instead of probing for services (see chooseBleDfuRoute).
 */
export async function flashCalliopeViaBleDfu(
  hex: string,
  name: string,
  resume?: BleDfuFamily,
): Promise<void> {
  if (!SUPPORT.ble) {
    throw new BluetoothDfuFailedError('Web Bluetooth not supported');
  }
  const c = await getBleConnection();
  const device = await getBleDevice(c);
  if (!device) {
    throw new BluetoothDfuFailedError('BLE device not accessible — please reconnect first.');
  }
  // Pick the DFU path by BLE service presence, not the boardVersion that
  // chip-detection returns — over BLE alone there's no way to distinguish
  // mini v1 (nRF51) from mini v2 (nRF52833 with legacy stack) from mini
  // v3 (nRF52833 with modern codal v2). Both v1 and v2 expose the legacy
  // micro:bit DFU Control Service `e95d93b0`; mini v3 doesn't. So:
  //
  //   - legacy `e95d93b0` present → delegate to upstream's V1 flash path:
  //     write 0x01 to e95d93b1, wait for the device to reboot into the
  //     SDK-8 Nordic DFU bootloader, stream firmware over the older DFU
  //     wire format.
  //
  //   - legacy absent → modern codal v2 stack (mini v3): use our custom
  //     open-link Nordic Secure DFU path which handles the buttonless
  //     `8EC9…` trigger + unbonded SDK 17 protocol.
  //
  // mini v1/v2 BLE-DFU runs our own Web Bluetooth legacy Nordic DFU client
  // (`ble-legacy-dfu-web.ts`). The upstream `connection.flash()` V1 path uses
  // the native Capacitor Nordic DFU plugin, which doesn't run in a browser, and
  // its service check targets `00001530` — which is on the Web Bluetooth GATT
  // blocklist. Our client + the `v1.0-calliope-webdfu` bootloader (DFU service
  // re-based to the non-blocklisted `e95d1530`) make web V1/V2 DFU work; the
  // post-reboot reconnect is to the same device handle (the bootloader keeps the
  // app's BD_ADDR). Requires a Calliope mini flashed with that bootloader.
  //
  // A mini 1/2 already in its bootloader (left there by an interrupted
  // transfer, or picked as "DfuTarg" in the device chooser) exposes the
  // bootloader's `e95d1530` instead and goes to the same client, without the
  // reboot. Resuming a legacy DFU does not probe at all: the legacy client
  // reconnects to the bootloader with its own retries.
  //
  // The partial flash before this may have left the link down. Without one,
  // every probe below answers "no such service", and a mini that could be
  // flashed would be sent to USB.
  if (resume !== 'legacy') {
    try {
      await connectGattStable(device);
    } catch (err) {
      throw new BluetoothDfuFailedError(`no Bluetooth link for the full flash: ${(err as Error)?.message ?? err}`);
    }
  }
  const present: string[] = [];
  if (!resume) {
    for (const uuid of DFU_ROUTE_SERVICES) {
      if (await deviceHasService(device, uuid)) present.push(uuid);
    }
  }
  const route = chooseBleDfuRoute(present, resume);
  if (route?.family === 'legacy') {
    appendLog({
      direction: 'info',
      text: resume
        ? 'Resuming mini v1/v2 legacy BLE-DFU in the bootloader (e95d1530)'
        : route.inBootloader
        ? 'Mini v1/v2 is in its bootloader (e95d1530) — legacy BLE-DFU without the reboot'
        : 'Detected micro:bit DFU Control service — using mini v1/v2 legacy BLE-DFU (e95d1530)',
    });
    const cleanHexV1 = stripMakeCodeMetadata(hex);
    updateState((s) => ({
      ...s,
      flashTransport: 'ble',
      flashProgress: undefined,
      flashPhase: 'reboot',
      flashPartial: false,
      bleError: undefined,
      lastFlashName: name,
    }));
    try {
      await flashOverLegacyDfuWeb({
        device,
        hex: cleanHexV1,
        inBootloader: route.inBootloader,
        onPhase: (p) => {
          const uiPhase = p === 'flashing' ? 'flashing'
            : p === 'finalising' ? 'finalising'
            : p === 'sending-init' ? 'check'
            : 'reboot';
          updateState((s) => ({
            ...s,
            flashPhase: uiPhase,
            flashProgress: p === 'finalising' ? 100 : undefined,
          }));
        },
        onProgress: (progress) => {
          const intPct = Math.round(progress * 100);
          updateState((s) => ({ ...s, flashPhase: 'flashing', flashProgress: intPct, flashPartial: false }));
          appendLog({ direction: 'info', text: `Flash: ${intPct}%`, kind: 'flash-progress' });
        },
      });
      updateState((s) => ({
        ...s,
        flashTransport: undefined,
        flashProgress: undefined,
        flashPhase: undefined,
        flashPartial: undefined,
        lastFlashAt: Date.now(),
      }));
      appendLog({ direction: 'info', text: `BLE-DFU flash finished: ${name}` });
    } catch (err) {
      updateState((s) => ({
        ...s,
        flashTransport: undefined,
        flashProgress: undefined,
        flashPhase: undefined,
        flashPartial: undefined,
      }));
      appendLog({ direction: 'info', text: `BLE-DFU flash failed: ${(err as Error)?.message ?? err}` });
      throw tagDfuFamily(err, 'legacy');
    }
    return;
  }

  // Decide the Nordic Secure-DFU (nRF52) path by an ACTUAL DFU service, NOT
  // c.getBoardVersion(): the name-based heuristic returns 'V2' for EVERY
  // Calliope mini, so an nRF51 (mini 1/2) that reached here — i.e. the legacy
  // e95d93b0 V1 path above already returned, so it's NOT in legacy DFU — would
  // be misrouted into Secure-DFU, which physically cannot work on nRF51. Gate
  // on the Nordic Secure DFU service (0xfe59) being present; if it isn't, fail
  // fast with an actionable message so flash.ts can fall back to USB instead of
  // attempting an impossible flash.
  if (route?.family !== 'secure') {
    throw new BluetoothDfuFailedError(
      'Kein BLE-DFU-Dienst gefunden. Drücke den Reset-Knopf dreimal schnell ' +
      'und verbinde erneut — oder übertrage per USB.',
    );
  }
  const boardVersion: 'V2' = 'V2';
  const cleanHex = stripMakeCodeMetadata(hex);
  appendLog({
    direction: 'info',
    text: `Flashing via BLE-DFU "${name}" (${Math.round(cleanHex.length / 1024)} KB)`,
  });
  updateState((s) => ({
    ...s,
    flashTransport: 'ble',
    flashProgress: undefined,
    flashPhase: 'reboot',
    flashPartial: false,
    bleError: undefined,
    lastFlashName: name,
  }));
  try {
    await flashOverNordicDfuWeb({
      device,
      hex: cleanHex,
      boardVersion,
      // When the caller knows the device is already parked in the bootloader
      // (e.g. a mid-DFU disconnect-retry — the device stays in DfuTarg), pass
      // it through so flashOverNordicDfuWeb skips the buttonless-enter dance
      // and resumes on the existing/reconnected bootloader link.
      sessionKind: route.inBootloader ? 'bootloader' : undefined,
      onPhase: (p: BluetoothDfuPhase) => {
        // Setup phases (everything before firmware streaming) keep
        // `flashProgress: undefined` so the UI shows an indeterminate
        // spinner — the few hundred ms of bootloader-entry + reconnect +
        // init-packet shouldn't be partial-percentages on the same bar
        // that the firmware stream will fill cleanly from 0..100.
        const uiPhase = p === 'flashing' ? 'flashing'
          : p === 'finalising' ? 'finalising'
          : (p === 'sending-init') ? 'check'
          : 'reboot';
        updateState((s) => ({
          ...s,
          flashPhase: uiPhase,
          flashProgress: p === 'finalising' ? 100 : undefined,
        }));
      },
      onProgress: (progress) => {
        // Called only during the firmware-streaming phase, with 0..1
        // mapped to firmware bytes transferred — render as 0..100 % on the
        // bar so the user sees a clean linear advance.
        const intPct = Math.round(progress * 100);
        updateState((s) => ({
          ...s,
          flashPhase: 'flashing',
          flashProgress: intPct,
          flashPartial: false,
        }));
        appendLog({ direction: 'info', text: `Flash: ${intPct}%`, kind: 'flash-progress' });
      },
    });
    updateState((s) => ({
      ...s,
      flashTransport: undefined,
      flashProgress: undefined,
      flashPhase: undefined,
      flashPartial: undefined,
      lastFlashAt: Date.now(),
    }));
    appendLog({ direction: 'info', text: `BLE-DFU flash finished: ${name}` });
  } catch (err) {
    updateState((s) => ({
      ...s,
      flashTransport: undefined,
      flashProgress: undefined,
      flashPhase: undefined,
      flashPartial: undefined,
    }));
    // Don't promote the error into state.bleError here — the caller
    // (flash.ts) decides whether to retry via USB or surface the failure.
    appendLog({ direction: 'info', text: `BLE-DFU flash failed: ${(err as Error)?.message ?? err}` });
    throw tagDfuFamily(err, 'secure');
  }
}

/**
 * Cheap probe: does the device expose a given primary service?
 *
 * Returns `false` on any failure — caller can fall through to whatever
 * default-path it had. Service discovery on an already-connected GATT is
 * cached by Chrome, so this is effectively a memo lookup after the first
 * call.
 */
async function deviceHasService(device: BluetoothDevice, uuid: BluetoothServiceUUID): Promise<boolean> {
  if (!device.gatt?.connected) return false;
  try {
    await device.gatt.getPrimaryService(uuid);
    return true;
  } catch {
    return false;
  }
}

function handleBleFlashError(err: unknown): void {
  // Local flash-specific error types come first — these carry domain
  // semantics ("DAL mismatch", "service missing") that the generic
  // classifier doesn't see. Everything else routes through the classifier
  // so we get one consistent BLE-error story.
  let error: ConnectionError | undefined;
  if (err instanceof BluetoothPartialFlashDalMismatchError) {
    error = connectionError('ble-runtime-mismatch');
    updateState((s) => ({ ...s, bleCanFlash: false }));
  } else if (err instanceof BluetoothPartialFlashServiceMissingError) {
    error = connectionError('ble-no-partial-flashing');
    updateState((s) => ({ ...s, bleCanFlash: false }));
  } else if (err instanceof BluetoothPartialFlashInvalidHexError) {
    error = connectionError('ble-hex-not-flashable');
  } else if (err instanceof DOMException && err.name === 'AbortError') {
    error = connectionError('ble-flash-aborted');
  } else if (err instanceof DeviceError && err.code === 'firmware-update-required') {
    error = connectionError('ble-runtime-mismatch');
    updateState((s) => ({ ...s, bleCanFlash: false }));
  } else {
    const classified = classifyBleError(err);
    error = classified.kind === 'aborted' ? connectionError('ble-flash-aborted') : classified.error;
  }
  updateState((s) => ({
    ...s,
    flashTransport: undefined,
    bleStatus: 'error',
    bleError: error,
    flashProgress: undefined,
    flashPhase: undefined,
  }));
  appendLog({ direction: 'error', text: `BLE flash failed (${error?.code}): ${(err as Error)?.message ?? err}` });
}

// ---- A mini in its bootloader, picked in the device chooser ----------------
//
// A mini that sits in its bootloader ("DfuTarg") can be picked in the chooser
// (see BOOTLOADER_FILTERS in ble-request-options.ts), but the library cannot
// connect to it: its connect reads the model number from the Device
// Information Service, which a bootloader does not have. The widget then holds
// the session itself, so the next transfer goes straight to the DFU path
// (flash.ts, flashOverBle with sessionKind 'dfu-bootloader'). The library
// keeps the picked device, so once the mini runs a program again its connect
// works as usual on the same handle.

let adoptedBootloader: { device: BluetoothDevice; onDrop: () => void } | null = null;

function releaseAdoptedBootloader(): boolean {
  if (!adoptedBootloader) return false;
  adoptedBootloader.device.removeEventListener('gattserverdisconnected', adoptedBootloader.onDrop);
  adoptedBootloader = null;
  return true;
}

/**
 * After the library failed to connect: is the device that was picked a mini
 * in its bootloader? If so, hold it as a connected session of kind
 * 'dfu-bootloader' and return true; otherwise leave everything as it is.
 */
export async function adoptBleBootloaderSession(): Promise<boolean> {
  if (!bleConn) return false;
  const device = await getBleDevice(bleConn);
  if (!device) return false;
  let result: BleSessionClassification;
  try {
    await connectGattStable(device);
    result = await classifyBleSessionFromDevice(device);
  } catch {
    return false;
  }
  if (result.kind !== 'dfu-bootloader') return false;
  const bv = boardVersionFromServices(result.services);
  appendLog({
    direction: 'info',
    text: `BLE: "${device.name ?? device.id}" is a mini in its bootloader (${result.reason}) — holding the link for a full flash`,
  });
  releaseAdoptedBootloader();
  const onDrop = () => {
    // A transfer drops the link on purpose; flash.ts ends the session after it.
    if (getState().flashInProgress) return;
    appendLog({ direction: 'info', text: 'BLE: the bootloader closed the link' });
    endAdoptedBleBootloaderSession();
  };
  device.addEventListener('gattserverdisconnected', onDrop);
  adoptedBootloader = { device, onDrop };
  updateState((s) => ({
    ...s,
    ...versionPatchFromServices(bv, s),
    bleStatus: 'connected',
    bleSessionKind: 'dfu-bootloader',
    bleDeviceName: device.name ?? s.bleDeviceName,
    bleHasPermission: true,
    userDisconnectedBle: false,
    bleCanFlash: true,
    bleCanCommunicate: false,
    bleError: connectionError('ble-dfu-bootloader'),
    connectedAt: Date.now(),
  }));
  return true;
}

/**
 * End a bootloader session the widget held (no-op otherwise): after a
 * transfer from it, or when the bootloader closed the link. The mini then
 * restarts into a program, and the usual reconnect takes over.
 */
export function endAdoptedBleBootloaderSession(): void {
  if (!releaseAdoptedBootloader()) return;
  updateState((s) => (s.bleSessionKind === 'dfu-bootloader'
    ? {
        ...s,
        bleStatus: 'disconnected',
        bleSessionKind: undefined,
        bleCanFlash: false,
        bleCanCommunicate: false,
        bleError: undefined,
      }
    : s));
}

export async function disconnectBle(): Promise<void> {
  endAdoptedBleBootloaderSession();
  if (!bleConn) return;
  const t = new Promise<void>((res) => setTimeout(res, 2000));
  try { await Promise.race([bleConn.disconnect(), t]); } catch { /* ignore */ }
}

// ---- Forget all paired BLE devices ------------------------------------------

/**
 * Tell the lib to forget the currently-cached device so the next connect()
 * shows a fresh picker. Upstream's `clearDevice()` does the work; we also
 * call browser-level forget on any remembered devices so a previously-
 * permitted Calliope re-appears in the chooser.
 */
export async function forgetAllBleDevices(): Promise<void> {
  if (bleConn) {
    try { await bleConn.clearDevice(); } catch { /* ignore */ }
  }
  if (typeof navigator !== 'undefined' && 'bluetooth' in navigator) {
    const bt = (navigator as unknown as {
      bluetooth: { getDevices?: () => Promise<BluetoothDevice[]> };
    }).bluetooth;
    if (bt.getDevices) {
      try {
        const all = await bt.getDevices();
        for (const d of all) {
          const f = d as unknown as { forget?: () => Promise<void> };
          if (f.forget) {
            try { await f.forget(); } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
    }
  }
  clearBleConn();
}

/** Outcome of a gesture-free reconnect attempt. */
export type QuietReconnectResult = 'connected' | 'no-device' | 'error';

/**
 * Reconnect to an already-permitted BLE device WITHOUT triggering a
 * `requestDevice()` chooser (which needs a user gesture and throws
 * "Must be handling a user gesture" from a background timer/daemon).
 *
 * We first confirm the device is still permitted via
 * `navigator.bluetooth.getDevices()`. Only then do we call the lib's
 * `connect()`, which reuses the cached handle. If `getDevices()` is empty —
 * which happens transiently right after a flash reboot while the device is
 * still coming back up — we return `'no-device'` so the caller can RETRY
 * rather than treat it as a permanent "permission gone" stop.
 */
export async function reconnectBleIfPermitted(): Promise<QuietReconnectResult> {
  if (!SUPPORT.ble) return 'error';
  if (typeof navigator === 'undefined' || !('bluetooth' in navigator)) return 'error';
  const bt = (navigator as unknown as {
    bluetooth: { getDevices?: () => Promise<BluetoothDevice[]> };
  }).bluetooth;
  // Decide whether a previously-permitted device is available to reconnect to
  // WITHOUT a chooser. `getDevices()` is the documented way — BUT on some
  // Chrome/Windows builds it returns an EMPTY list even for a device that is
  // permitted AND actively advertising (HW-observed 2026-06-08: post-flash
  // auto-reconnect got 'no-device' for 13 straight attempts, then a manual
  // Connect succeeded immediately). So getDevices() alone is not a reliable
  // gate. Our durable `trackedDevices` cache (populated by the requestDevice
  // intercept, module-level, survives disconnects/flash reboots) is the
  // reliable fallback signal that we hold a reconnectable BluetoothDevice.
  let permitted = false;
  if (bt.getDevices) {
    try {
      const devices = await bt.getDevices();
      if (devices && devices.length > 0) permitted = true;
    } catch { /* fall through to the cache check */ }
  }
  if (!permitted && trackedDevices.size > 0) permitted = true;
  if (!permitted) return 'no-device';
  try {
    const c = await getBleConnection();
    // Block the chooser for the duration of this silent reconnect: if the lib
    // has no retained device it falls back to requestDevice(), which must NOT
    // open a pairing dialog from a background timer (see chooser-gate.ts). The
    // intercept then throws a "user gesture" error, caught below as no-device.
    await withChooserBlocked(() => c.connect());
    updateState((s) => ({ ...s, bleHasPermission: true }));
    return 'connected';
  } catch (err) {
    // A "must be handling a user gesture" rejection means the lib fell back to
    // requestDevice() (it had no retained device) — not silently reconnectable.
    // Report no-device so the daemon keeps waiting for an explicit Connect
    // instead of surfacing a hard error.
    const msg = (err as Error)?.message ?? '';
    if (/user gesture/i.test(msg)) return 'no-device';
    return 'error';
  }
}

/**
 * Refresh whether the browser remembers a previously-permitted BLE device
 * for this origin. Called on init so the UI can show a remembered name even
 * before the first connect, and so the reconnect daemon knows whether
 * there's anything to reconnect to.
 */
export async function refreshPairedBleStatus(): Promise<void> {
  if (typeof navigator === 'undefined' || !('bluetooth' in navigator)) return;
  const bt = (navigator as unknown as {
    bluetooth: { getDevices?: () => Promise<BluetoothDevice[]> };
  }).bluetooth;
  if (!bt.getDevices) return;
  try {
    const known = await bt.getDevices();
    const first = known[0] as unknown as { name?: string; id?: string } | undefined;
    updateState((s) => ({
      ...s,
      bleHasPermission: known.length > 0,
      bleDeviceName: s.bleDeviceName ?? first?.name ?? first?.id,
    }));
  } catch {
    /* permissions backend unavailable — leave state alone */
  }
}
