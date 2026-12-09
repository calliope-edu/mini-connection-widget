import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUniversalHex, microbitBoardId } from '@microbit/microbit-universal-hex';
import MemoryMap from 'nrf-intel-hex';
import { usbFlashDataSource } from '../src/usb-flash-data.ts';

// Two distinguishable images, as MakeCode would build for an nRF51 board
// (mini 1/2, board ID 0x9900) and an nRF52833 board (mini 3, 0x9903).
function imageHex(fill: number): string {
  const bytes = new Uint8Array(64).fill(fill);
  return MemoryMap.fromPaddedUint8Array(bytes).asHexString() + '\n';
}
const V1_HEX = imageHex(0x11);
const V2_HEX = imageHex(0x22);
const UNIVERSAL = createUniversalHex([
  { hex: V1_HEX, boardId: microbitBoardId.V1 },
  { hex: V2_HEX, boardId: microbitBoardId.V2 },
]);

/** First data byte of a plain Intel HEX, i.e. which image it is. */
function firstByte(hex: string): number {
  const map = MemoryMap.fromHex(hex);
  const [, bytes] = map.entries().next().value!;
  return bytes[0];
}

test('Universal Hex: the DAPLink path gets the image of the connected board', async () => {
  const source = usbFlashDataSource(UNIVERSAL);
  const v1 = await source('V1');
  const v2 = await source('V2');
  assert.equal(typeof v1, 'string');
  // Both come back as plain Intel HEX the library's partial flash can parse —
  // the raw Universal Hex throws "Invalid record type 0x0A" there.
  assert.throws(() => MemoryMap.fromHex(UNIVERSAL));
  assert.equal(firstByte(v1 as string), 0x11);
  assert.equal(firstByte(v2 as string), 0x22);
});

test('plain hex passes through, minus MakeCode metadata after EOF', async () => {
  const withMeta = V2_HEX + ':0400000AABCDEF00\nproject source …\n';
  const out = (await usbFlashDataSource(withMeta)('V2')) as string;
  assert.equal(out.trim(), V2_HEX.trim());
  assert.equal(firstByte(out), 0x22);
});
