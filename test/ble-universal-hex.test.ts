import './browser-globals.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUniversalHex, microbitBoardId } from '@microbit/microbit-universal-hex';
import MemoryMap from 'nrf-intel-hex';
import { extractAppBin } from '../src/ble-dfu-web.ts';
import {
  BluetoothPartialFlashDalMismatchError,
  BluetoothPartialFlashInvalidHexError,
  BluetoothPartialFlashStaleLayoutError,
  flashOverBluetoothWeb,
  parseImagesForPartialFlash,
} from '../src/ble-flash-web.ts';
import { extractAppBinV1 } from '../src/ble-legacy-dfu-web.ts';
import { detectHexRamClass } from '../src/hex-inspect.ts';

const MAKECODE_MAGIC = [
  0x70, 0x8e, 0x3b, 0x92, 0xc6, 0x15, 0xa8, 0x41,
  0xc4, 0x98, 0x66, 0xc9, 0x75, 0xee, 0x51, 0x97,
];
const PROJECT_SOURCE = ':0400000AABCDEF00\nproject source …\n';

interface Board {
  /** Start of the application in flash (what DFU writes). */
  app: number;
  /** Start of the MakeCode region (what partial flash writes). */
  makeCode: number;
  /** Initial stack pointer, i.e. the RAM size the image needs. */
  msp: number;
  /** Fill byte for the hashes and the program, to tell the images apart. */
  fill: number;
}
const MINI_12: Board = { app: 0x18000, makeCode: 0x35000, msp: 0x20008000, fill: 0x11 };
const MINI_3: Board = { app: 0x1c000, makeCode: 0x45000, msp: 0x20020000, fill: 0x22 };
const REGION_BYTES = 128;

const dalHash = (b: Board) => new Uint8Array(8).fill(b.fill);

/** A MakeCode image: vector table at the app start, then the MakeCode region. */
function imageHex(b: Board, makeCode = true): string {
  const app = new Uint8Array(64).fill(b.fill);
  new DataView(app.buffer).setUint32(0, b.msp, true);
  const region = new Uint8Array(REGION_BYTES).fill(b.fill);
  if (makeCode) region.set(MAKECODE_MAGIC);
  return new MemoryMap([[b.app, app], [b.makeCode, region]]).asHexString() + '\n';
}

const V1_HEX = imageHex(MINI_12);
const V2_HEX = imageHex(MINI_3);
const UNIVERSAL = createUniversalHex([
  { hex: V1_HEX, boardId: microbitBoardId.V1 },
  { hex: V2_HEX, boardId: microbitBoardId.V2 },
]);
const V1_ONLY = createUniversalHex([{ hex: V1_HEX, boardId: microbitBoardId.V1 }]);
const V2_ONLY = createUniversalHex([{ hex: V2_HEX, boardId: microbitBoardId.V2 }]);

/**
 * What the mini's runtime reports besides the DAL hash. By default the layout
 * of the program it runs: its runtime ends where the MakeCode region starts.
 */
interface Layout {
  /** End of the runtime region (the running program's `FLASH_PROGRAM_END`). */
  runtimeEnd?: number;
  /** Where the runtime found the MakeCode marker: the MakeCode region's start. */
  markerAt?: number;
  /** The MakeCode hash after that marker. */
  makeCodeHash?: Uint8Array;
}

/**
 * A Calliope mini in pairing mode that speaks the partial-flashing protocol:
 * reports the given DAL hash, acknowledges each 64-byte block and keeps what
 * was written.
 */
function fakeMini(b: Board, reportedDalHash = dalHash(b), regionBytes = REGION_BYTES, layout: Layout = {}) {
  const markerAt = layout.markerAt ?? b.makeCode;
  const runtimeEnd = layout.runtimeEnd ?? markerAt;
  const flash = new Map<number, number>();
  let finished = false;
  let block: Uint8Array[] = [];
  const characteristic = Object.assign(new EventTarget(), {
    value: undefined as DataView | undefined,
    startNotifications: async () => {},
    stopNotifications: async () => {},
    writeValueWithoutResponse: async (data: Uint8Array) => {
      const reply = respond(data);
      if (!reply) return;
      characteristic.value = new DataView(new Uint8Array(reply).buffer);
      characteristic.dispatchEvent(new Event('characteristicvaluechanged'));
    },
  });
  function respond(data: Uint8Array): number[] | undefined {
    if (data[0] === 0xee) return [0xee, 1, 0]; // status: pairing mode
    if (data[0] === 0x00) { // region info: 1 = DAL, 2 = MakeCode
      const out = new DataView(new ArrayBuffer(18));
      out.setUint8(1, data[1]);
      out.setUint32(2, data[1] === 1 ? b.app : markerAt);
      out.setUint32(6, data[1] === 1 ? runtimeEnd : markerAt + regionBytes);
      const bytes = new Uint8Array(out.buffer);
      bytes.set(data[1] === 1 ? reportedDalHash : layout.makeCodeHash ?? new Uint8Array(8).fill(0xee), 10);
      return [...bytes];
    }
    if (data[0] === 0x01) { // flash data: 4 packets of 16 bytes, then an ack
      block.push(data.slice());
      if (block.length < 4) return undefined;
      const [lo, hi] = block;
      const addr = ((hi[1] << 24) | (hi[2] << 16) | (lo[1] << 8) | lo[2]) >>> 0;
      block.forEach((p, i) => p.subarray(4).forEach((v, j) => flash.set(addr + i * 16 + j, v)));
      block = [];
      return [0x01, 0xff];
    }
    if (data[0] === 0x02) finished = true;
    return undefined;
  }
  const gatt = {
    connected: true,
    getPrimaryService: async () => ({ getCharacteristic: async () => characteristic }),
  };
  return {
    device: { gatt } as unknown as BluetoothDevice,
    written: () => Uint8Array.from([...flash].sort((x, y) => x[0] - y[0]).map(([, v]) => v)),
    firstAddress: () => Math.min(...flash.keys()),
    finished: () => finished,
  };
}

// ---- Partial flash ----------------------------------------------------------

for (const [name, board, plain] of [['mini 1/2', MINI_12, V1_HEX], ['mini 3', MINI_3, V2_HEX]] as const) {
  test(`partial flash: ${name} gets its own image, from a Universal Hex as from a plain hex`, async () => {
    const expected = MemoryMap.fromHex(plain).slicePad(board.makeCode, REGION_BYTES);
    for (const hex of [UNIVERSAL, plain]) {
      const mini = fakeMini(board);
      await flashOverBluetoothWeb({ device: mini.device, hex });
      assert.equal(mini.firstAddress(), board.makeCode);
      assert.deepEqual(mini.written(), expected);
      assert.ok(mini.finished());
    }
  });
}

test('partial flash: a MakeCode program is sent up to its end, not across the whole region the mini reports', async () => {
  // A mini 3 with MakeCode 9 reports 0x46000-0x73000 (180 KB) as its region.
  const mini = fakeMini(MINI_3, dalHash(MINI_3), 0x73000 - 0x46000);
  await flashOverBluetoothWeb({ device: mini.device, hex: V2_HEX });
  assert.deepEqual(mini.written(), MemoryMap.fromHex(V2_HEX).slicePad(MINI_3.makeCode, REGION_BYTES));
  assert.ok(mini.finished());
});

test('partial flash: no image with the DAL hash of the device is a DAL mismatch, nothing is written', async () => {
  const mini = fakeMini(MINI_3, new Uint8Array(8).fill(0x99));
  await assert.rejects(
    flashOverBluetoothWeb({ device: mini.device, hex: UNIVERSAL }),
    BluetoothPartialFlashDalMismatchError,
  );
  assert.equal(mini.written().length, 0);
});

// Blocks put on over Bluetooth onto a mini that ran a MakeCode program: the
// MakeCode program's marker and hashes stay in flash behind Blocks, which
// reports them as its own (measured on a mini 3, 2026-12-16: Blocks' runtime
// ends at 0x3dd04, the stale marker sits at 0x46000).
const BLOCKS_OVER_MAKECODE: Layout = { runtimeEnd: 0x3dd04 - 0x46000 + MINI_3.makeCode };

test('partial flash: a stale layout behind another program goes to the full flash, nothing is written', async () => {
  const mini = fakeMini(MINI_3, dalHash(MINI_3), REGION_BYTES, BLOCKS_OVER_MAKECODE);
  await assert.rejects(
    flashOverBluetoothWeb({ device: mini.device, hex: UNIVERSAL }),
    BluetoothPartialFlashStaleLayoutError,
  );
  assert.equal(mini.written().length, 0);
  assert.ok(!mini.finished());
});

test('partial flash: a stale layout with the same program\'s hash is not taken for "already on the mini"', async () => {
  // Without the layout check the identical hash would reset the mini and
  // report success while Blocks keeps running.
  const sameProgram = { ...BLOCKS_OVER_MAKECODE, makeCodeHash: new Uint8Array(8).fill(MINI_3.fill) };
  const mini = fakeMini(MINI_3, dalHash(MINI_3), REGION_BYTES, sameProgram);
  await assert.rejects(
    flashOverBluetoothWeb({ device: mini.device, hex: V2_HEX }),
    BluetoothPartialFlashStaleLayoutError,
  );
});

test('partial flash: a stale layout is a DAL mismatch to the callers, which then do the full flash', () => {
  assert.ok(new BluetoothPartialFlashStaleLayoutError() instanceof BluetoothPartialFlashDalMismatchError);
});

test('partial flash: the runtime ending inside the page before the program is the layout of the program on the mini', async () => {
  // MakeCode 9 on a mini 3: runtime ends at 0x45e84, program at 0x46000.
  const mini = fakeMini(MINI_3, dalHash(MINI_3), REGION_BYTES, { runtimeEnd: MINI_3.makeCode - 0x17c });
  await flashOverBluetoothWeb({ device: mini.device, hex: V2_HEX });
  assert.equal(mini.firstAddress(), MINI_3.makeCode);
  assert.ok(mini.finished());
});

test('partial flash: an image without MakeCode data does not stand in the way of the other', () => {
  const mixed = createUniversalHex([
    { hex: imageHex(MINI_12, false), boardId: 0x9901 },
    { hex: V2_HEX, boardId: microbitBoardId.V2 },
  ]);
  assert.deepEqual(parseImagesForPartialFlash(mixed).map((i) => i.dalHash), [dalHash(MINI_3)]);
});

test('partial flash: a Universal Hex without any MakeCode data is an invalid hex', () => {
  const none = createUniversalHex([
    { hex: imageHex(MINI_12, false), boardId: microbitBoardId.V1 },
    { hex: imageHex(MINI_3, false), boardId: microbitBoardId.V2 },
  ]);
  assert.throws(() => parseImagesForPartialFlash(none), BluetoothPartialFlashInvalidHexError);
});

// ---- Full flash (DFU) -------------------------------------------------------

test('Secure DFU (mini 3) takes the nRF52833 image', () => {
  assert.deepEqual(extractAppBin(UNIVERSAL), extractAppBin(V2_HEX));
  assert.equal(extractAppBin(UNIVERSAL).at(-1), MINI_3.fill);
});

test('Legacy DFU (mini 1/2) takes the nRF51 image', () => {
  assert.deepEqual(extractAppBinV1(UNIVERSAL), extractAppBinV1(V1_HEX));
  assert.equal(extractAppBinV1(UNIVERSAL).at(-1), MINI_12.fill);
});

test('DFU: the other board IDs of a chip family are matched too', () => {
  const universal = createUniversalHex([
    { hex: V1_HEX, boardId: 0x9901 },
    { hex: V2_HEX, boardId: 0x9904 },
  ]);
  assert.deepEqual(extractAppBinV1(universal), extractAppBinV1(V1_HEX));
  assert.deepEqual(extractAppBin(universal), extractAppBin(V2_HEX));
});

test("DFU: a Universal Hex without the board's image is rejected", () => {
  assert.throws(() => extractAppBin(V1_ONLY), /no Calliope mini 3/);
  assert.throws(() => extractAppBinV1(V2_ONLY), /no Calliope mini 1\/2/);
});

// ---- RAM check (mini 1 or 2) ------------------------------------------------

test('RAM class of a Universal Hex is that of its mini 1/2 image', () => {
  assert.equal(detectHexRamClass(UNIVERSAL), '32kb');
  assert.equal(detectHexRamClass(UNIVERSAL + PROJECT_SOURCE), '32kb');
  const small = createUniversalHex([
    { hex: imageHex({ ...MINI_12, msp: 0x20004000 }), boardId: microbitBoardId.V1 },
    { hex: V2_HEX, boardId: microbitBoardId.V2 },
  ]);
  assert.equal(detectHexRamClass(small), '16kb');
});

test('RAM class of a Universal Hex without a mini 1/2 image is unknown', () => {
  assert.equal(detectHexRamClass(V2_ONLY), undefined);
});
