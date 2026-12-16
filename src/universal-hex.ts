import type { BoardVersion } from '@microbit/microbit-connection';
import { isUniversalHex, separateUniversalHex } from '@microbit/microbit-universal-hex';
import { stripMakeCodeMetadata } from './helpers';

/**
 * Universal Hex board IDs per chip family. One ID per micro:bit board
 * revision, and tools differ in which one they write for an image (e.g.
 * microbit-universal-hex uses 0x9900 for nRF51, MicroPython's combined hexes
 * 0x9901), so a whole family is matched — as DAPLink does for drag & drop.
 * Calliope reuses these IDs: nRF51 = mini 1 / mini 2, nRF52833 = mini 3.
 */
const BOARD_IDS: Record<BoardVersion, number[]> = {
  V1: [0x9900, 0x9901],
  V2: [0x9903, 0x9904, 0x9905, 0x9906],
};

/**
 * The images in a hex file, as plain Intel HEX that nrf-intel-hex can parse
 * (it throws on the Universal Hex record types 0x0A–0x0E): every image of a
 * Universal Hex, or just the file itself, untouched, when it is a plain hex.
 *
 * For callers that can only tell which image fits by asking the device
 * (Bluetooth partial flash compares DAL hashes).
 */
export function hexImages(hex: string): string[] {
  if (!isUniversalHex(hex)) return [hex];
  return separateUniversalHex(stripMakeCodeMetadata(hex)).map((p) => p.hex);
}

/**
 * The image a hex file holds for one chip family ('V1' = nRF51 = mini 1/2,
 * 'V2' = nRF52833 = mini 3), or undefined when a Universal Hex has none for
 * it. A plain hex is returned untouched: it doesn't say which board it is for.
 */
export function hexImageFor(hex: string, version: BoardVersion): string | undefined {
  if (!isUniversalHex(hex)) return hex;
  const ids = BOARD_IDS[version];
  return separateUniversalHex(stripMakeCodeMetadata(hex)).find((p) => ids.includes(p.boardId))?.hex;
}
