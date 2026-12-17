import { test } from 'node:test';
import assert from 'node:assert/strict';
import MemoryMap from 'nrf-intel-hex';
import {
  chooseBleDfuRoute,
  dfuFamilyOf,
  isResumableDfuError,
  tagDfuFamily,
} from '../src/ble-dfu-route.ts';
import { BluetoothDfuFailedError, BluetoothDfuServiceMissingError } from '../src/ble-dfu-web.ts';
import { flashOverLegacyDfuWeb } from '../src/ble-legacy-dfu-web.ts';
import {
  augmentRequestDeviceOptions,
  MINI12_BOOTLOADER_SERVICE,
  MINI3_BOOTLOADER_SERVICE,
} from '../src/ble-request-options.ts';
import { boardVersionFromServices, classifyBleSession, SERVICE_UUIDS } from '../src/ble-state.ts';

const MINI12_PROGRAM = [SERVICE_UUIDS.deviceInfo, SERVICE_UUIDS.uart, SERVICE_UUIDS.legacyDfuControl];
const MINI12_BOOTLOADER = [SERVICE_UUIDS.legacyDfu];
const MINI3_PROGRAM = [SERVICE_UUIDS.deviceInfo, SERVICE_UUIDS.uart, SERVICE_UUIDS.partialFlash, SERVICE_UUIDS.nordicDfu];
const MINI3_BOOTLOADER = [SERVICE_UUIDS.nordicDfu];

// ---- Which DFU path ---------------------------------------------------------

test('a mini 1/2 program goes to the legacy DFU through the reboot', () => {
  assert.deepEqual(chooseBleDfuRoute(MINI12_PROGRAM), { family: 'legacy', inBootloader: false });
});

test('a mini 1/2 in its bootloader goes to the legacy DFU without the reboot', () => {
  assert.deepEqual(chooseBleDfuRoute(MINI12_BOOTLOADER), { family: 'legacy', inBootloader: true });
});

test('a mini 3, program or bootloader, goes to Secure DFU, which finds out which itself', () => {
  assert.deepEqual(chooseBleDfuRoute(MINI3_PROGRAM), { family: 'secure', inBootloader: undefined });
  assert.deepEqual(chooseBleDfuRoute(MINI3_BOOTLOADER), { family: 'secure', inBootloader: undefined });
});

test('no DFU service the browser can reach: no route', () => {
  assert.equal(chooseBleDfuRoute([SERVICE_UUIDS.deviceInfo, SERVICE_UUIDS.uart]), undefined);
  assert.equal(chooseBleDfuRoute([]), undefined);
});

test('a resumed mini 1/2 DFU stays on the legacy path, whatever the probe saw', () => {
  // Measured 2026-12-16 on a mini 2: after the drop the bootloader showed
  // neither e95d93b0 nor fe59, and the resume ended in "Kein BLE-DFU-Dienst".
  assert.deepEqual(chooseBleDfuRoute([], 'legacy'), { family: 'legacy', inBootloader: true });
  assert.deepEqual(chooseBleDfuRoute(MINI3_BOOTLOADER, 'legacy'), { family: 'legacy', inBootloader: true });
});

test('a resumed mini 3 DFU stays on Secure DFU, in the bootloader', () => {
  assert.deepEqual(chooseBleDfuRoute([], 'secure'), { family: 'secure', inBootloader: true });
});

test('service UUIDs are compared without regard to case', () => {
  assert.deepEqual(
    chooseBleDfuRoute([SERVICE_UUIDS.legacyDfu.toUpperCase()]),
    { family: 'legacy', inBootloader: true },
  );
});

// ---- Resume bookkeeping ----------------------------------------------------

test('an error carries the family of the path that threw it', () => {
  const err = tagDfuFamily(new BluetoothDfuFailedError('GATT disconnected mid-DFU'), 'legacy');
  assert.equal(dfuFamilyOf(err), 'legacy');
  assert.equal(err.message, 'GATT disconnected mid-DFU');
  assert.ok(err instanceof BluetoothDfuFailedError);
  assert.equal(dfuFamilyOf(new Error('x')), undefined);
  assert.equal(dfuFamilyOf(undefined), undefined);
  assert.equal(tagDfuFamily('not an object', 'secure'), 'not an object');
});

test('a drop in the middle of a DFU and a failed bootloader reconnect are resumable', () => {
  assert.ok(isResumableDfuError(new BluetoothDfuFailedError('GATT disconnected mid-DFU')));
  assert.ok(isResumableDfuError(new BluetoothDfuFailedError('Could not reconnect to bootloader after 7 attempts: x')));
});

test('a bootloader without a reachable DFU service is not resumable', () => {
  assert.equal(isResumableDfuError(new BluetoothDfuServiceMissingError()), false);
  assert.equal(isResumableDfuError(new BluetoothDfuFailedError('Kein BLE-DFU-Dienst gefunden.')), false);
});

// ---- Recognising the mini 1/2 bootloader ----------------------------------

test('the mini 1/2 bootloader is a bootloader even under the program\'s name', () => {
  const r = classifyBleSession({ services: MINI12_BOOTLOADER, deviceName: 'Calliope mini [tipov]', connected: true });
  assert.equal(r.kind, 'dfu-bootloader');
  assert.equal(boardVersionFromServices(MINI12_BOOTLOADER), 'V1');
});

test('a mini 1/2 program stays app-mode', () => {
  const r = classifyBleSession({ services: MINI12_PROGRAM, deviceName: 'Calliope mini [tipov]', connected: true });
  assert.equal(r.kind, 'app-mode');
});

// ---- Device chooser --------------------------------------------------------

/** What @microbit/microbit-connection asks for (requestDeviceWeb). */
const upstreamOptions = () => ({
  filters: [{ namePrefix: 'BBC micro:bit' }, { namePrefix: 'uBit' }, { namePrefix: 'Calliope mini' }],
  optionalServices: ['e95d0753-251d-470a-a062-fa1922dfa9a8'],
});

test('the Calliope chooser also lists minis in their bootloader', () => {
  const out = augmentRequestDeviceOptions(upstreamOptions()) as { filters: BluetoothLEScanFilter[] };
  assert.deepEqual(out.filters.slice(0, 3), upstreamOptions().filters);
  assert.deepEqual(out.filters.slice(3), [
    { services: [MINI12_BOOTLOADER_SERVICE] },
    { services: [MINI3_BOOTLOADER_SERVICE] },
  ]);
});

test('a chooser aimed at one mini by name lists the bootloaders too', () => {
  const out = augmentRequestDeviceOptions({
    filters: [{ namePrefix: 'Calliope mini [tipov]' }],
  }) as { filters: BluetoothLEScanFilter[] };
  assert.equal(out.filters.length, 3);
});

test('the bootloader filters are added once', () => {
  const once = augmentRequestDeviceOptions(upstreamOptions());
  const twice = augmentRequestDeviceOptions(once) as { filters: unknown[]; optionalServices: unknown[] };
  assert.deepEqual(twice, once);
});

test('the optional services keep upstream\'s and add ours, including both bootloaders', () => {
  const out = augmentRequestDeviceOptions(upstreamOptions()) as { optionalServices: BluetoothServiceUUID[] };
  assert.equal(out.optionalServices[0], 'e95d0753-251d-470a-a062-fa1922dfa9a8');
  assert.ok(out.optionalServices.includes(MINI12_BOOTLOADER_SERVICE));
  assert.ok(out.optionalServices.includes(MINI3_BOOTLOADER_SERVICE));
});

test('other choosers keep their filters', () => {
  const other = augmentRequestDeviceOptions({ filters: [{ namePrefix: 'Thingy' }] }) as { filters: unknown[] };
  assert.deepEqual(other.filters, [{ namePrefix: 'Thingy' }]);
  const all = augmentRequestDeviceOptions({ acceptAllDevices: true }) as Record<string, unknown>;
  assert.equal(all.filters, undefined);
  assert.equal(augmentRequestDeviceOptions(undefined), undefined);
});

// ---- Legacy DFU client, started in the bootloader --------------------------

const LD = 'e95d1530-251d-470a-a062-fa1922dfa9a8';
const LDC = 'e95d1531-251d-470a-a062-fa1922dfa9a8';
const LDP = 'e95d1532-251d-470a-a062-fa1922dfa9a8';
const APP_DFU_CONTROL = 'e95d93b0-251d-470a-a062-fa1922dfa9a8';

/**
 * A mini 1/2 in Calliope's bootloader, as far as the legacy client talks to
 * it: e95d1530 with control point and packet characteristics. It keeps the
 * firmware it is sent. Its name is the program's, as Chrome reports it after
 * a drop in the middle of a transfer.
 */
function fakeMini12Bootloader() {
  const received: number[] = [];
  const asked: string[] = [];
  let size = 0;
  let state = '';
  let prn = 0;
  let sincePrn = 0;
  const device = new EventTarget() as EventTarget & { name: string; id: string; gatt: unknown };
  const notifier = (uuid: string) => {
    const c = new EventTarget() as EventTarget & Record<string, unknown>;
    c.uuid = uuid;
    c.startNotifications = async () => c;
    c.stopNotifications = async () => c;
    c.notify = (bytes: number[]) => setTimeout(() => {
      c.value = new DataView(Uint8Array.from(bytes).buffer);
      c.dispatchEvent(new Event('characteristicvaluechanged'));
    }, 1);
    return c;
  };
  const control = notifier(LDC);
  const notify = control.notify as (b: number[]) => void;
  control.writeValue = async (v: Uint8Array) => {
    const d = Array.from(v);
    if (d[0] === 1) state = 'size';
    if (d[0] === 2) { if (d[1] === 0) state = 'init'; else notify([0x10, 2, 1]); }
    if (d[0] === 8) prn = d[1] | (d[2] << 8);
    if (d[0] === 3) { state = 'fw'; sincePrn = 0; }
    if (d[0] === 4) notify([0x10, 4, 1]);
  };
  const packet = { uuid: LDP } as Record<string, unknown>;
  packet.writeValueWithoutResponse = async (v: Uint8Array) => {
    const d = Array.from(v);
    if (state === 'size') {
      size = new DataView(Uint8Array.from(d).buffer).getUint32(8, true);
      state = '';
      notify([0x10, 1, 1]);
      return;
    }
    if (state !== 'fw') return;
    received.push(...d);
    if (received.length >= size) { notify([0x10, 3, 1]); return; }
    if (prn && ++sincePrn >= prn) {
      sincePrn = 0;
      const n = received.length;
      notify([0x11, n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24]);
    }
  };
  const service = {
    uuid: LD,
    getCharacteristic: async (uuid: string) => (uuid === LDC ? control : packet),
  };
  const gatt = {
    connected: false,
    connect: async () => { gatt.connected = true; return gatt; },
    disconnect: () => { gatt.connected = false; },
    getPrimaryService: async (uuid: string) => {
      asked.push(uuid);
      if (uuid === LD) return service;
      throw new DOMException(`No Services matching UUID ${uuid} found in Device.`, 'NotFoundError');
    },
  };
  Object.assign(device, { name: 'Calliope mini [tipov]', id: 'mini2', gatt });
  return { device: device as unknown as BluetoothDevice, received, asked };
}

function v1Hex(bytes: number): { hex: string; app: Uint8Array } {
  const app = Uint8Array.from({ length: bytes }, (_, i) => (i * 7 + 3) & 255);
  const map = new MemoryMap();
  map.set(0x18000, app);
  return { hex: map.asHexString(), app };
}

test('resuming in the bootloader skips the reboot and sends the whole program', async () => {
  const mini = fakeMini12Bootloader();
  const { hex, app } = v1Hex(400);
  await flashOverLegacyDfuWeb({ device: mini.device, hex, inBootloader: true });
  assert.ok(!mini.asked.includes(APP_DFU_CONTROL), 'asked the program for its DFU control');
  assert.deepEqual(Uint8Array.from(mini.received), app);
});
