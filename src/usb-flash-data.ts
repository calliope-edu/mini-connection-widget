import { FlashDataError, type BoardVersion, type FlashDataSource } from '@microbit/microbit-connection';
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

/** The image of a Universal Hex for one chip family, or undefined if it has none. */
function universalHexPart(universalHex: string, version: BoardVersion): string | undefined {
  const ids = BOARD_IDS[version];
  return separateUniversalHex(universalHex).find((p) => ids.includes(p.boardId))?.hex;
}

/**
 * Flash data for the CMSIS-DAP / DAPLink USB path (mini 1 / mini 3).
 *
 * The library calls the data source with the board version it read from the
 * DAPLink board ID ('V1' = nRF51, 'V2' = nRF52833), and its partial flash
 * parses the result with nrf-intel-hex — which throws on the Universal Hex
 * record types (0x0A–0x0E), and that throw escapes `flash()` without a
 * full-flash fallback. So a Universal Hex (what MakeCode downloads) must be
 * split into the board's own image first; a plain hex passes through
 * unchanged. This replaces the library's `createUniversalHexFlashDataSource`,
 * which only matches one board ID per version (0x9900 / 0x9903) and so misses
 * e.g. an nRF51 image tagged 0x9901.
 *
 * MakeCode's project source after the EOF record is stripped first (a
 * Universal Hex has its single EOF at the very end, so nothing of it is lost).
 *
 * The mini 2 (J-Link OB) path uses `jlinkHexImage` below instead.
 */
export function usbFlashDataSource(hex: string): FlashDataSource {
  const clean = stripMakeCodeMetadata(hex);
  return async (boardVersion) => {
    if (!isUniversalHex(clean)) return clean;
    const part = universalHexPart(clean, boardVersion);
    if (part === undefined) throw new FlashDataError('No matching part');
    return part;
  };
}

/**
 * The hex to stream to the mini 2's J-Link OB (MSD image programming).
 *
 * Newer J-Link OB firmware parses a Universal Hex itself, but older firmware
 * doesn't, so a Universal Hex is reduced to its nRF51 image: plain Intel HEX,
 * the same as pxt-calliope sends (its single-variant `mbdal` build). A plain
 * hex passes through. MakeCode's project source after the EOF record is
 * stripped either way.
 */
export function jlinkHexImage(hex: string): string {
  const clean = stripMakeCodeMetadata(hex);
  if (!isUniversalHex(clean)) return clean;
  const part = universalHexPart(clean, 'V1');
  if (part === undefined) {
    throw new Error('This Universal Hex has no Calliope mini 1/2 (nRF51) image');
  }
  return part;
}
