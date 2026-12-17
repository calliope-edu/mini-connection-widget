import './browser-globals.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import MemoryMap from 'nrf-intel-hex';
import { BluetoothDfuFailedError } from '../src/ble-dfu-web.ts';
import { flashOverLegacyDfuWeb, legacyDfuTiming } from '../src/ble-legacy-dfu-web.ts';

// A Calliope mini 1/2 bootloader (Nordic SDK 8 legacy DFU, e95d1530) as far as
// the widget sees it: control point (write + notify) and packet characteristic
// (write without response), PRN every N packets, REPORT_RECEIVED_IMAGE_SIZE,
// and VALIDATE checking the CRC-16 from the init packet against what it got.

legacyDfuTiming.stallMs = 40;
legacyDfuTiming.settleMs = 0;

const APP_SIZE = 4000; // 200 packets of 20 bytes, 25 PRN batches

function appImage(): Uint8Array {
  const app = new Uint8Array(APP_SIZE);
  for (let i = 0; i < app.length; i++) app[i] = (i * 7 + (i >> 8)) & 0xff;
  return app;
}

function hexFor(app: Uint8Array): string {
  return new MemoryMap({ 0x18000: app }).asHexString();
}

function crc16(data: Uint8Array): number {
  let crc = 0xffff;
  for (const b of data) {
    crc ^= b << 8;
    for (let j = 0; j < 8; j++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

interface Faults {
  /** Firmware packets (0-based, counted as written) that never reach the bootloader. */
  dropPackets?: Set<number>;
  /** PRNs (0-based) the browser never sees. */
  dropPrns?: Set<number>;
  /** Resolve packet writes only after the notification they trigger is out,
   * as Chrome on Windows can (the PRN for a batch arrives before the write of
   * its last packet resolves). */
  lateWriteResolve?: boolean;
}

class FakeChar extends EventTarget {
  value: DataView | undefined;
  writeDelayMs = 0;
  constructor(private onWrite: (u8: Uint8Array) => void) { super(); }
  async writeValue(v: BufferSource) { this.onWrite(toU8(v)); }
  async writeValueWithoutResponse(v: BufferSource) {
    this.onWrite(toU8(v));
    if (this.writeDelayMs) await new Promise((r) => setTimeout(r, this.writeDelayMs));
  }
  async startNotifications() { return this; }
  async stopNotifications() { return this; }
  notify(bytes: number[]) {
    setTimeout(() => {
      this.value = new DataView(new Uint8Array(bytes).buffer);
      this.dispatchEvent(new Event('characteristicvaluechanged'));
    }, 0);
  }
}

function toU8(v: BufferSource): Uint8Array {
  return v instanceof Uint8Array ? new Uint8Array(v) : new Uint8Array(v as ArrayBuffer);
}

function u32(n: number): number[] {
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}

function fakeBootloader(faults: Faults = {}) {
  let mode: 'idle' | 'sizes' | 'init' | 'firmware' = 'idle';
  let imageSize = 0;
  let init = new Uint8Array(0);
  let prnInterval = 0;
  let prnCount = 0;
  let packetNo = 0;
  let prnNo = 0;
  const received: number[] = [];
  const log = { activated: false, sizeQueries: 0, startAt: 0 };

  const control: FakeChar = new FakeChar((u8) => {
    switch (u8[0]) {
      case 0x01: mode = 'sizes'; log.startAt = Date.now(); break;
      case 0x02:
        if (u8[1] === 0x00) mode = 'init';
        else control.notify([0x10, 0x02, 0x01]);
        break;
      case 0x08:
        prnInterval = u8[1] | (u8[2] << 8);
        prnCount = prnInterval;
        break;
      case 0x03: mode = 'firmware'; break;
      case 0x07:
        log.sizeQueries += 1;
        control.notify([0x10, 0x07, 0x01, ...u32(received.length)]);
        break;
      case 0x04: {
        const expected = init[12] | (init[13] << 8);
        const ok = received.length === imageSize && crc16(new Uint8Array(received)) === expected;
        control.notify([0x10, 0x04, ok ? 0x01 : 0x05]);
        break;
      }
      case 0x05: log.activated = true; break;
    }
  });

  const packet = new FakeChar((u8) => {
    if (mode === 'sizes') {
      imageSize = new DataView(u8.buffer).getUint32(8, true);
      mode = 'idle';
      control.notify([0x10, 0x01, 0x01]);
    } else if (mode === 'init') {
      init = u8;
      mode = 'idle';
    } else if (mode === 'firmware') {
      const n = packetNo++;
      if (faults.dropPackets?.has(n)) return;
      received.push(...u8);
      if (received.length === imageSize) {
        control.notify([0x10, 0x03, 0x01]);
      } else if (prnInterval && --prnCount === 0) {
        prnCount = prnInterval;
        if (!faults.dropPrns?.has(prnNo++)) control.notify([0x11, ...u32(received.length)]);
      }
    }
  });

  if (faults.lateWriteResolve) packet.writeDelayMs = 2;

  const service = {
    getCharacteristic: async (uuid: string) => (uuid.startsWith('e95d1531') ? control : packet),
  };
  const device = Object.assign(new EventTarget(), {
    name: 'DfuTarg',
    gatt: { connected: true, getPrimaryService: async () => service, disconnect() { /* */ } },
  });
  return { device: device as unknown as BluetoothDevice, received: () => new Uint8Array(received), log };
}

test('legacy DFU: a clean stream flashes the image and activates it', async () => {
  const app = appImage();
  const bl = fakeBootloader();
  await flashOverLegacyDfuWeb({ device: bl.device, hex: hexFor(app) });
  assert.deepEqual(bl.received(), app);
  assert.equal(bl.log.activated, true);
  assert.equal(bl.log.sizeQueries, 0);
});

test('legacy DFU: a PRN that arrives before its batch\'s last write resolves is not lost', async () => {
  const app = appImage();
  const bl = fakeBootloader({ lateWriteResolve: true });
  await flashOverLegacyDfuWeb({ device: bl.device, hex: hexFor(app) });
  assert.deepEqual(bl.received(), app);
  assert.equal(bl.log.activated, true);
  assert.equal(bl.log.sizeQueries, 0);
});

test('legacy DFU: packets lost at the end of a batch are sent again from the bootloader\'s count', async () => {
  const app = appImage();
  // Batch 12 is packets 96..103; the last three never arrive, so no PRN comes.
  const bl = fakeBootloader({ dropPackets: new Set([101, 102, 103]) });
  await flashOverLegacyDfuWeb({ device: bl.device, hex: hexFor(app) });
  assert.deepEqual(bl.received(), app);
  assert.equal(bl.log.activated, true);
  assert.equal(bl.log.sizeQueries, 1);
});

test('legacy DFU: a lost packet-receipt notification does not stall the stream', async () => {
  const app = appImage();
  const bl = fakeBootloader({ dropPrns: new Set([5, 17]) });
  await flashOverLegacyDfuWeb({ device: bl.device, hex: hexFor(app) });
  assert.deepEqual(bl.received(), app);
  assert.equal(bl.log.activated, true);
  assert.equal(bl.log.sizeQueries, 2);
});

test('legacy DFU: the last packet lost is sent again before RECEIVE_FIRMWARE completes', async () => {
  const app = appImage();
  const bl = fakeBootloader({ dropPackets: new Set([APP_SIZE / 20 - 1]) });
  await flashOverLegacyDfuWeb({ device: bl.device, hex: hexFor(app) });
  assert.deepEqual(bl.received(), app);
  assert.equal(bl.log.activated, true);
});

test('legacy DFU: a packet lost mid-batch fails validation instead of starting a broken program', async () => {
  const app = appImage();
  const bl = fakeBootloader({ dropPackets: new Set([98]) });
  await assert.rejects(
    flashOverLegacyDfuWeb({ device: bl.device, hex: hexFor(app) }),
    (e: unknown) => e instanceof BluetoothDfuFailedError && /0x4 failed/.test(e.message),
  );
  assert.equal(bl.log.activated, false);
});

test('legacy DFU: a stream that never gets through again gives up after a bounded number of resyncs', async () => {
  const app = appImage();
  const drop = new Set<number>();
  for (let i = 60; i < 1000; i++) drop.add(i);
  const bl = fakeBootloader({ dropPackets: drop });
  await assert.rejects(
    flashOverLegacyDfuWeb({ device: bl.device, hex: hexFor(app) }),
    (e: unknown) => e instanceof BluetoothDfuFailedError && /stalled 13 times/.test(e.message),
  );
  assert.equal(bl.log.activated, false);
});

test('legacy DFU: START_DFU waits until the link to the bootloader has settled', async () => {
  // Windows updates the connection parameters about 1 s after connecting; an
  // erase started before that makes the mini miss the update and drop the link.
  legacyDfuTiming.settleMs = 700;
  try {
    const app = appImage();
    const bl = fakeBootloader();
    const connectedBy = Date.now();
    await flashOverLegacyDfuWeb({ device: bl.device, hex: hexFor(app) });
    assert.ok(bl.log.startAt - connectedBy >= 690, `START after ${bl.log.startAt - connectedBy} ms`);
    assert.deepEqual(bl.received(), app);
    assert.equal(bl.log.activated, true);
  } finally {
    legacyDfuTiming.settleMs = 0;
  }
});
