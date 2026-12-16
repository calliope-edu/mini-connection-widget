import './browser-globals.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import MemoryMap from 'nrf-intel-hex';
import { flashOverBluetoothWeb, pairingSwitchTimings } from '../src/ble-flash-web.ts';

// The switch into pairing mode waits seconds on a real mini; scale it down.
Object.assign(pairingSwitchTimings, {
  resetDisconnectMs: 150,
  resetProbeMs: 100,
  linkLossMs: 600,
  rebootMs: 50,
  serviceTries: [0, 50, 100],
  serviceTimeoutMs: 200,
});

const MAKECODE_MAGIC = [
  0x70, 0x8e, 0x3b, 0x92, 0xc6, 0x15, 0xa8, 0x41,
  0xc4, 0x98, 0x66, 0xc9, 0x75, 0xee, 0x51, 0x97,
];
const APP = 0x1c000;
const MAKECODE = 0x45000;
const REGION_BYTES = 128;
const DAL_HASH = new Uint8Array(8).fill(0x22);

function makeCodeHex(): string {
  const app = new Uint8Array(64).fill(0x22);
  new DataView(app.buffer).setUint32(0, 0x20020000, true);
  const region = new Uint8Array(REGION_BYTES).fill(0x22);
  region.set(MAKECODE_MAGIC);
  return new MemoryMap([[APP, app], [MAKECODE, region]]).asHexString() + '\n';
}
const HEX = makeCodeHex();

interface MiniBehaviour {
  /** Reset commands the mini never gets (Chrome reports them written). */
  lostResets?: number;
  /**
   * When the browser notices that the link dropped after the restart, in ms
   * after the reset; undefined: it never does on its own.
   */
  linkLossMs?: number;
  /** Links after the restart on which the service doesn't show. */
  linksWithoutService?: number;
  /** ...and whether discovery hangs there instead of failing. */
  discoveryHangs?: boolean;
}

/**
 * A Calliope mini 3 in application mode that restarts into pairing mode as
 * the real one does: at once, without ending the link, so the old link goes
 * dead and the browser only notices later (or, with `linkLossMs` left out,
 * not at all).
 */
function rebootingMini(b: MiniBehaviour = {}) {
  let mode: 'application' | 'pairing' = 'application';
  let restarting = false;
  let linkAlive = true;
  let lostResets = b.lostResets ?? 0;
  let linksWithoutService = b.linksWithoutService ?? 0;
  let finished = false;
  const resets: number[] = [];
  const written = new Map<number, number>();
  let block: Uint8Array[] = [];

  const device = new EventTarget() as EventTarget & { gatt: typeof gatt };
  const characteristic = Object.assign(new EventTarget(), {
    value: undefined as DataView | undefined,
    startNotifications: async () => {},
    stopNotifications: async () => {},
    writeValueWithoutResponse: async (data: Uint8Array) => {
      if (!linkAlive) return; // a dead link: the write goes nowhere
      const reply = respond(data);
      if (!reply) return;
      characteristic.value = new DataView(new Uint8Array(reply).buffer);
      characteristic.dispatchEvent(new Event('characteristicvaluechanged'));
    },
  });

  function restart() {
    resets.push(Date.now());
    linkAlive = false;
    restarting = true;
    setTimeout(() => { mode = 'pairing'; restarting = false; }, 30);
    if (b.linkLossMs !== undefined) setTimeout(() => dropLink(), b.linkLossMs);
  }

  function respond(data: Uint8Array): number[] | undefined {
    if (data[0] === 0xff) {
      if (lostResets > 0) { lostResets--; return undefined; }
      restart();
      return undefined;
    }
    if (data[0] === 0xee) return [0xee, 1, mode === 'pairing' ? 0 : 1];
    if (data[0] === 0x00) {
      const out = new DataView(new ArrayBuffer(18));
      out.setUint8(1, data[1]);
      out.setUint32(2, data[1] === 1 ? APP : MAKECODE);
      out.setUint32(6, data[1] === 1 ? MAKECODE : MAKECODE + REGION_BYTES);
      const bytes = new Uint8Array(out.buffer);
      bytes.set(data[1] === 1 ? DAL_HASH : new Uint8Array(8).fill(0xee), 10);
      return [...bytes];
    }
    if (data[0] === 0x01) {
      assert.equal(mode, 'pairing', 'flash data written outside pairing mode');
      block.push(data.slice());
      if (block.length < 4) return undefined;
      const [lo, hi] = block;
      const addr = ((hi[1] << 24) | (hi[2] << 16) | (lo[1] << 8) | lo[2]) >>> 0;
      block.forEach((p, i) => p.subarray(4).forEach((v, j) => written.set(addr + i * 16 + j, v)));
      block = [];
      return [0x01, 0xff];
    }
    if (data[0] === 0x02) finished = true;
    return undefined;
  }

  function dropLink() {
    if (!gatt.connected) return;
    gatt.connected = false;
    device.dispatchEvent(new Event('gattserverdisconnected'));
  }

  const gatt = {
    device,
    connected: true,
    connect: async () => {
      if (restarting) throw new Error('Connection attempt failed.');
      gatt.connected = true;
      linkAlive = true;
      return gatt;
    },
    disconnect: () => dropLink(),
    getPrimaryService: async () => {
      if (mode === 'pairing' && linksWithoutService > 0) {
        linksWithoutService--;
        if (b.discoveryHangs) return new Promise<never>(() => {});
        throw new DOMException('No Services matching UUID found in Device.', 'NotFoundError');
      }
      return { getCharacteristic: async () => characteristic };
    },
  };
  device.gatt = gatt;

  return {
    device: device as unknown as BluetoothDevice,
    resets: () => resets.length,
    finished: () => finished,
    written: () => written.size,
  };
}

test('mode switch: a restart the browser notices late is not answered with a second reset', async () => {
  // The supervision timeout runs out after the first wait for the disconnect.
  const mini = rebootingMini({ linkLossMs: 400 });
  await flashOverBluetoothWeb({ device: mini.device, hex: HEX });
  assert.equal(mini.resets(), 1);
  assert.ok(mini.finished());
  assert.equal(mini.written(), REGION_BYTES);
});

test('mode switch: a reset command the mini never got is sent again', async () => {
  const mini = rebootingMini({ lostResets: 1, linkLossMs: 20 });
  await flashOverBluetoothWeb({ device: mini.device, hex: HEX });
  assert.equal(mini.resets(), 1);
  assert.ok(mini.finished());
});

test('mode switch: a dropped link the browser never reports is dropped by the widget', async () => {
  const mini = rebootingMini({});
  await flashOverBluetoothWeb({ device: mini.device, hex: HEX });
  assert.equal(mini.resets(), 1);
  assert.ok(mini.finished());
});

test('mode switch: no partial-flashing service on the first links after the restart is a reconnect, not a full flash', async () => {
  for (const discoveryHangs of [false, true]) {
    const mini = rebootingMini({ linkLossMs: 20, linksWithoutService: 2, discoveryHangs });
    await flashOverBluetoothWeb({ device: mini.device, hex: HEX, serviceMissingRetries: 0 });
    assert.equal(mini.resets(), 1);
    assert.ok(mini.finished(), `finished (discovery ${discoveryHangs ? 'hangs' : 'fails'})`);
  }
});
