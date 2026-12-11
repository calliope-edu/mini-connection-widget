import type { FlashDataSource } from '@microbit/microbit-connection';
import { createUniversalHexFlashDataSource } from '@microbit/microbit-connection/universal-hex';
import { stripMakeCodeMetadata } from './helpers';

/**
 * Flash data for the CMSIS-DAP / DAPLink USB path (mini 1 / mini 3).
 *
 * The library calls the data source with the board version it read from the
 * DAPLink board ID ('V1' = 0x9900/0x9901, 'V2' = 0x9903…), and its partial
 * flash parses the result with nrf-intel-hex — which throws on the Universal
 * Hex record types (0x0A–0x0E), and that throw escapes `flash()` without a
 * full-flash fallback. So a Universal Hex (what MakeCode downloads) must be
 * split into the board's own image first. The library's
 * `createUniversalHexFlashDataSource` does exactly that; a plain hex passes
 * through unchanged.
 *
 * MakeCode's project source after the EOF record is stripped first (a
 * Universal Hex has its single EOF at the very end, so nothing of it is lost).
 *
 * Only for this path: the mini 2's J-Link OB parses Universal Hex itself and
 * gets the whole file (segger-jlink.ts).
 */
export function usbFlashDataSource(hex: string): FlashDataSource {
  return createUniversalHexFlashDataSource(stripMakeCodeMetadata(hex));
}
