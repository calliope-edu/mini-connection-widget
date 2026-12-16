import './browser-globals.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import MemoryMap from 'nrf-intel-hex';
import { partialFlashLength } from '../src/ble-flash-web.ts';

// What a mini 3 running MakeCode 9 reports for the MakeCode region (measured
// 2026-12-16): the whole rest of flash up to the bootloader.
const MINI_3_REGION = { start: 0x46000, end: 0x73000 };

function map(...segments: [number, number][]): MemoryMap {
  return new MemoryMap(segments.map(([addr, len]) => [addr, new Uint8Array(len).fill(0x42)]));
}

test('MakeCode: streams to the end of the program, not to the end of the region', () => {
  // The MakeCode 9 image of a mini 3: runtime from 0x1c000, program from
  // 0x46000 to 0x46e90, then bootloader and its settings beyond the region.
  const m = map([0x1c000, 0x46e90 - 0x1c000], [0x77000, 25580], [0x7e000, 4899], [0x10001014, 8]);
  assert.equal(partialFlashLength({ map: m, kind: 'makecode' }, MINI_3_REGION), 0xec0); // 3776 B, 59 blocks
});

test('MakeCode: the end is rounded up to a whole 64-byte block', () => {
  assert.equal(partialFlashLength({ map: map([0x46000, 1]), kind: 'makecode' }, MINI_3_REGION), 64);
  assert.equal(partialFlashLength({ map: map([0x46000, 64]), kind: 'makecode' }, MINI_3_REGION), 64);
  assert.equal(partialFlashLength({ map: map([0x46000, 65]), kind: 'makecode' }, MINI_3_REGION), 128);
});

test('MakeCode: data further on in the region counts, gaps before it are streamed', () => {
  const m = map([0x46000, 0x100], [0x48000, 0x10]);
  assert.equal(partialFlashLength({ map: m, kind: 'makecode' }, MINI_3_REGION), 0x2040);
});

test('MakeCode: never past the region, even if the data runs on', () => {
  // mini 1/2: the DAL reports the region end as 0x3bbff.
  const region = { start: 0x34400, end: 0x3bbff };
  const m = map([0x18000, 0x3c000 - 0x18000]);
  assert.equal(partialFlashLength({ map: m, kind: 'makecode' }, region), 0x7800);
});

test('MakeCode: a mini 1/2 image streams only its program too', () => {
  // The MakeCode 9 image of a mini 1/2: DAL and program up to 0x35290; what
  // lies from 0x3c000 on is outside the region the DAL reports.
  const m = map([0x18000, 0x35290 - 0x18000], [0x3c000, 14452], [0x3fc00, 32]);
  assert.equal(partialFlashLength({ map: m, kind: 'makecode' }, { start: 0x34400, end: 0x3bbff }), 0xec0);
});

test('MakeCode: no data inside the region writes the whole region, as before', () => {
  const m = map([0x1c000, 0x100]);
  assert.equal(partialFlashLength({ map: m, kind: 'makecode' }, MINI_3_REGION), 0x2d000);
});

test('MicroPython: always the whole region, so old files in the filesystem are erased', () => {
  const m = map([0x6d000, 0x40]);
  assert.equal(partialFlashLength({ map: m, kind: 'micropython' }, { start: 0x6d000, end: 0x73000 }), 0x6000);
});
