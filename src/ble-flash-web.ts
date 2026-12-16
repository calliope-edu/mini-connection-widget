/**
 * BLE partial flashing over Web Bluetooth, ported from the
 * `calliope-edu/mini-connection` fork.
 *
 * Upstream `@microbit/microbit-connection@1.0.0-beta.*`'s `connection.flash()`
 * works on Capacitor native (iOS/Android) but fails on Web Bluetooth — the
 * partial-flash protocol relies on tight write+notify sequencing that
 * Capacitor's web fallback doesn't deliver reliably (observed: timeouts in
 * `writeForNotification` and `NotSupportedError: GATT operation failed for
 * unknown reason`).
 *
 * This module talks to `navigator.bluetooth` directly. It expects:
 *   - The device has been picked & paired by upstream's `connection.connect()`.
 *   - OS-level pairing exists (the partial-flashing characteristic is
 *     authenticated on CODAL builds).
 *
 * Protocol reference:
 *   codal-microbit-v2/docs/bluetooth/MicroBitPartialFlashing.md
 *   MakeCode's webble.ts (PartialFlashingService)
 */

import MemoryMap from 'nrf-intel-hex';
import { connectGatt, connectGattStable } from './gatt-connect';
import { appendLog } from './log';
import { hexImages } from './universal-hex';

/**
 * Partial-flash trace. Goes to the widget log panel AND mirrors to the
 * browser console (like `ble-dfu-web`'s dfu-ble trace) — the widget's panel
 * isn't always visible (e.g. inside an iframe-embedded editor), but DevTools
 * is, and the partial-flash timing/OutOfOrder diagnostics are most useful
 * there during debugging.
 */
function pfLog(m: string): void {
  // appendLog mirrors info/error to the console in dev (see log.ts).
  appendLog({ direction: 'info', text: `pf-ble: ${m}` });
}

// ---- Service / characteristic UUIDs ----------------------------------------

const PARTIAL_FLASH_SERVICE_UUID = 'e97dd91d-251d-470a-a062-fa1922dfa9a8';
const PARTIAL_FLASH_CHAR_UUID = 'e97d3b10-251d-470a-a062-fa1922dfa9a8';

// ---- MakeCode magic marker -------------------------------------------------

const MAGIC_MARKER = new Uint8Array([
  0x70, 0x8e, 0x3b, 0x92, 0xc6, 0x15, 0xa8, 0x41, 0xc4, 0x98, 0x66, 0xc9, 0x75,
  0xee, 0x51, 0x97,
]);

// ---- Protocol opcodes ------------------------------------------------------

const Cmd = {
  RegionInfo: 0x00,
  FlashData: 0x01,
  EndOfTransmission: 0x02,
  Status: 0xee,
  Reset: 0xff,
} as const;

const Region = {
  SoftDevice: 0x00,
  Dal: 0x01,
  MakeCode: 0x02,
} as const;

const Mode = {
  Pairing: 0x00,
  Application: 0x01,
} as const;

const FlashAck = {
  OutOfOrder: 0xaa,
  Written: 0xff,
} as const;

// ---- Errors ----------------------------------------------------------------

/**
 * The DAL hash on the connected device doesn't match the hex's expected DAL
 * hash. Partial flashing is impossible — the user must do a full USB flash
 * first to update the runtime.
 */
export class BluetoothPartialFlashDalMismatchError extends Error {
  constructor() {
    super('DAL hash mismatch — full USB flash required before BLE partial flashing can resume');
    this.name = 'BluetoothPartialFlashDalMismatchError';
  }
}

/**
 * The device reports the hashes of a MakeCode program it no longer runs: an
 * earlier program's layout table left in flash behind the running one (see
 * `deviceLayoutMatchesImage`). A DAL mismatch in effect: the runtime on the
 * device isn't the one the hex was built for, so only a full flash helps.
 */
export class BluetoothPartialFlashStaleLayoutError extends BluetoothPartialFlashDalMismatchError {
  constructor() {
    super();
    this.message = 'The partial-flash layout on the Calliope belongs to an earlier program';
    this.name = 'BluetoothPartialFlashStaleLayoutError';
  }
}

/**
 * The hex file doesn't contain the MakeCode magic marker — i.e. it isn't a
 * MakeCode-compiled binary. Partial flashing only works for MakeCode hexes.
 */
export class BluetoothPartialFlashInvalidHexError extends Error {
  constructor() {
    super('Hex does not contain a MakeCode magic marker');
    this.name = 'BluetoothPartialFlashInvalidHexError';
  }
}

/**
 * The partial-flashing service isn't advertised on the device. Most likely
 * the firmware was built without partial flashing, or the device is running
 * a non-MakeCode hex.
 */
export class BluetoothPartialFlashServiceMissingError extends Error {
  constructor() {
    super('Calliope is not exposing the partial-flashing service');
    this.name = 'BluetoothPartialFlashServiceMissingError';
  }
}

/**
 * The service answers, but the running program has no memory map for it: the
 * ML data program and other firmware built without addlayouttable.py. That is
 * the device's real answer and not a stale GATT view, so a reconnect can't
 * change it; only a full flash can.
 */
export class BluetoothPartialFlashNoLayoutTableError extends BluetoothPartialFlashServiceMissingError {
  constructor() {
    super();
    this.message = 'The program on the Calliope has no partial-flash layout table';
    this.name = 'BluetoothPartialFlashNoLayoutTableError';
  }
}

// ---- High-level entry point ------------------------------------------------

export type BluetoothFlashPhase =
  | 'refreshing'
  | 'running'
  | 'pairing-mode-switch'
  | 'reconnecting'
  | 'flashing'
  | 'finalising';

export interface FlashOverBluetoothOptions {
  device: BluetoothDevice;
  hex: string;
  onProgress?: (progress: number) => void;
  onPhase?: (phase: BluetoothFlashPhase) => void;
  signal?: AbortSignal;
  /**
   * How many times to retry the whole run on "service missing" / stale-GATT
   * errors. Defaults to 1 (= one retry after a coordinated GATT refresh).
   */
  serviceMissingRetries?: number;
}

/**
 * Run a complete partial-flashing operation. Resolves once the device has
 * acknowledged END_OF_TRANSMISSION and is rebooting back into application
 * mode. The caller is expected to set up its own UART subscription afterwards
 * (give the program ~1.5 s to start).
 */
export async function flashOverBluetoothWeb(
  opts: FlashOverBluetoothOptions,
): Promise<void> {
  const trace = pfLog;
  const phase = (p: BluetoothFlashPhase) => {
    trace(`phase=${p}`);
    opts.onPhase?.(p);
  };
  const tries = Math.max(1, 1 + (opts.serviceMissingRetries ?? 1));

  if (!opts.device.gatt) {
    throw new Error('BluetoothDevice has no GATT');
  }

  // Don't disconnect proactively — upstream's connection wrapper still owns
  // the existing GATT. Try the cached service tree first; if it's stale we
  // catch the failure and do one coordinated refresh+retry.
  phase('running');
  opts.onProgress?.(0.05);

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt > 0) {
      trace(`retrying after ${describeRetryReason(lastErr)} (attempt ${attempt + 1}/${tries})`);
      phase('refreshing');
      opts.onProgress?.(0.04);
      await refreshGatt(opts.device);
      opts.onProgress?.(0.06);
    }
    try {
      await runOnce(opts, phase, trace);
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableFlashError(err)) throw err;
      trace(`attempt failed: ${(err as Error).message}`);
    }
  }
  throw lastErr ?? new Error('Flash failed');
}

function isRetryableFlashError(err: unknown): boolean {
  if (err instanceof BluetoothPartialFlashNoLayoutTableError) return false;
  if (err instanceof BluetoothPartialFlashServiceMissingError) return true;
  // Timeouts on writeNoNotify / openCharacteristic surface as plain Errors
  // with a "timeout: …" prefix. They almost always mean Chrome's GATT cache
  // is stale, which a coordinated refresh+reconnect cures.
  const msg = (err as Error)?.message ?? '';
  return /^timeout:/.test(msg);
}

function describeRetryReason(err: unknown): string {
  if (err instanceof BluetoothPartialFlashServiceMissingError) return 'service-missing';
  const msg = (err as Error)?.message ?? '';
  if (/^timeout:/.test(msg)) return msg;
  return 'unknown error';
}

async function runOnce(
  opts: FlashOverBluetoothOptions,
  phase: (p: BluetoothFlashPhase) => void,
  trace: (m: string) => void,
): Promise<void> {
  const server = await connectGatt(opts.device);

  const session = new BluetoothPartialFlashSession(server);
  let switchedMode = false;

  try {
    await session.run(opts.hex, {
      signal: opts.signal,
      onProgress: (p: number) => {
        // Map raw protocol progress 0..1 onto 15..99 % of overall work so
        // the bar keeps advancing past whatever the pre-flash phases
        // already filled in.
        if (!switchedMode) phase('flashing');
        opts.onProgress?.(0.15 + p * 0.84);
      },
      reconnect: async () => {
        switchedMode = true;
        phase('pairing-mode-switch');
        opts.onProgress?.(0.08);
        // The mini is rebooting, so this first connect may well fail; the
        // attempts below go on from there.
        try {
          await refreshGatt(opts.device);
        } catch (err) {
          trace(`refresh after the mode switch failed: ${(err as Error).message}`);
        }
        phase('reconnecting');
        for (let i = 0; i < 6; i++) {
          try {
            const s = await connectGatt(opts.device);
            opts.onProgress?.(0.12);
            return s;
          } catch (err) {
            trace(`reconnect attempt ${i + 1} failed: ${(err as Error).message}`);
            await delay(500 + i * 250);
          }
        }
        return null;
      },
    });
    phase('finalising');
    opts.onProgress?.(1);
  } finally {
    await session.dispose();
  }
}

/**
 * Force a clean disconnect + fresh GATT connection so Chrome re-discovers
 * services. Cached service trees survive across `gatt.connect()` calls when
 * the underlying connection was kept by the OS, which is exactly what makes
 * partial flashing flaky after a device-side reboot.
 */
async function refreshGatt(device: BluetoothDevice): Promise<void> {
  if (!device.gatt) return;
  if (device.gatt.connected) {
    try { device.gatt.disconnect(); } catch { /* may already be gone */ }
    // Disconnects are async at the OS level. Give Chrome a beat to finish
    // tearing down before we open a new connection — otherwise we sometimes
    // get back the stale GATT view we tried to discard.
    await delay(400);
  }
  await connectGattStable(device);
}

// ---- Hex parsing -----------------------------------------------------------

interface ParsedHex {
  /** Binary contents of the MakeCode region (and onwards). */
  bin: Uint8Array;
  /**
   * The parsed hex memory map, kept so the flash loop can slice
   * region-clamped, 0xFF-padded blocks by absolute address (matching
   * upstream's unprogrammed-tail-is-0xFF behaviour) rather than relying on
   * `bin`'s zero-padded contiguous segment.
   */
  map: MemoryMap;
  /** Offset of the magic marker within `bin` — always 0 by construction. */
  magicOffset: number;
  /** First absolute address of the MakeCode region. */
  baseAddr: number;
  /** 8-byte DAL hash extracted from the hex (post magic marker). */
  dalHash: Uint8Array;
  /** 8-byte MakeCode hash extracted from the hex. */
  makeCodeHash: Uint8Array;
  /**
   * Which runtime the image is for. A MakeCode image is streamed only up to
   * the end of its own data; a MicroPython one writes its whole filesystem
   * region (see `partialFlashLength`).
   */
  kind: 'makecode' | 'micropython';
}

/**
 * How many bytes a partial flash streams, from the start of the region the
 * device reports for the program (`region.start`), always a multiple of the
 * 64-byte block.
 *
 * MakeCode: up to the end of the image's data inside the region, as
 * MakeCode's own Bluetooth flashing does (pxt `webble.ts` streams to the end
 * of the hex's data, not to the region end). A CODAL device reports the
 * whole rest of flash as the region (`0x46000-0x73000` on a mini 3, 180 KB),
 * but a typical program is a few KB; padding that out with 0xFF took over
 * two minutes. Nothing beyond the data has to be written for the new program
 * to start: the runtime checks the magic marker and hashes at the start of
 * the region, the device erases each page (4 KB on a mini 3, 1 KB on a
 * mini 1/2) before writing its first block, so the rest of the last page
 * reads as erased, and END_OF_TRANSMISSION clears the flag that would
 * otherwise boot the mini into Bluetooth mode. Pages after the program keep
 * whatever was there, as with MakeCode's own flashing; a mini 1/2 even
 * blanks stale embedded source there itself at END_OF_TRANSMISSION.
 *
 * MicroPython: the whole region, which is the filesystem; old files must not
 * survive in it.
 *
 * Never more than the region (rounded up to a whole block). An image with no
 * data inside the region writes the whole region, as before.
 */
export function partialFlashLength(
  parsed: Pick<ParsedHex, 'map' | 'kind'>,
  region: { start: number; end: number },
): number {
  const regionBytes = Math.max(0, region.end - region.start);
  const whole = Math.ceil(regionBytes / 64) * 64;
  if (parsed.kind !== 'makecode') return whole;
  let dataEnd = -1;
  for (const [segStart, bytes] of parsed.map) {
    const segEnd = segStart + bytes.length;
    if (segEnd <= region.start || segStart >= region.end) continue;
    dataEnd = Math.max(dataEnd, Math.min(segEnd, region.end));
  }
  if (dataEnd <= region.start) return whole;
  return Math.min(whole, Math.ceil((dataEnd - region.start) / 64) * 64);
}

/**
 * Whether the MakeCode layout the device reports belongs to the program it
 * runs, so a partial flash would actually replace that program.
 *
 * The runtime (CODAL on a mini 3, DAL on a mini 1/2) looks for MakeCode's
 * magic marker page by page, from the first page at or after the end of its
 * own image (`FLASH_PROGRAM_END`) up to the scratch page, and reports what it
 * finds (`MicroBitMemoryMap::findHashes()`): the runtime region as
 * `APP_START..FLASH_PROGRAM_END`, the MakeCode region as starting where the
 * marker was found, and the two hashes that follow the marker. A full flash
 * over Bluetooth only rewrites as much flash as the new program needs, so
 * when Blocks or the ML data program goes onto a mini that ran a MakeCode
 * program, the earlier program's marker stays further on in flash, and the
 * new program reports the earlier MakeCode program's hashes. A partial flash
 * of a MakeCode hex then passes the hash checks and writes the MakeCode part
 * into flash the running program never looks at: it reports success and the
 * mini still runs Blocks (measured on a mini 3, 2026-12-16: Blocks reports
 * its runtime end as 0x3dd04, the ML data program 0x3af3c, a MakeCode 9
 * program 0x45e84; the stale marker sat at 0x46000).
 *
 * In a MakeCode hex the marker sits at the start of the first page after its
 * runtime (`image.baseAddr`). The layout is the running program's own when
 * the device found the marker at that address and its runtime ends less than
 * 4 KB before it. On a mini 3 (4 KB pages, `FLASH_PROGRAM_END` includes the
 * initialised data) that is exactly "in the page before the marker". On a
 * mini 1/2 (1 KB pages) the DAL reports `__etext`, without the initialised
 * data that follows it, so the marker can be a page or two further on; 4 KB
 * still tells the runtime of another program apart, which ends tens of KB
 * away (Blocks vs MakeCode).
 *
 * A MicroPython layout table states its regions itself, so there is no
 * runtime end to compare with; MicroPython images always pass.
 */
export function deviceLayoutMatchesImage(
  image: Pick<ParsedHex, 'baseAddr' | 'kind'>,
  dal: { end: number },
  mc: { start: number },
): boolean {
  if (image.kind !== 'makecode') return true;
  const gap = image.baseAddr - dal.end;
  return mc.start === image.baseAddr && gap >= 0 && gap < 0x1000;
}

export function parseMakeCodeHex(hex: string): ParsedHex {
  const map = MemoryMap.fromHex(hex);
  for (const [segStart, bytes] of map) {
    const u8: Uint8Array = bytes;
    for (
      let i = 0;
      i + MAGIC_MARKER.length + 16 <= u8.length;
      i += 16 // markers are 16-byte aligned in MakeCode
    ) {
      let match = true;
      for (let j = 0; j < MAGIC_MARKER.length; j++) {
        if (u8[i + j] !== MAGIC_MARKER[j]) { match = false; break; }
      }
      if (match) {
        return {
          bin: u8.slice(i),
          map,
          magicOffset: 0,
          baseAddr: segStart + i,
          dalHash: u8.slice(i + MAGIC_MARKER.length, i + MAGIC_MARKER.length + 8),
          makeCodeHash: u8.slice(i + MAGIC_MARKER.length + 8, i + MAGIC_MARKER.length + 16),
          kind: 'makecode',
        };
      }
    }
  }
  throw new BluetoothPartialFlashInvalidHexError();
}

// ---- MicroPython layout-table parsing -------------------------------------

/**
 * MicroPython hex layout-table magic numbers. Emitted by `addlayouttable.py`
 * in the FIRMWARE/micropython-calliope-mini-v3 build. The codal partial
 * flashing service on the device parses the same magic — see
 * codal-microbit-v2 `MicroBitMemoryMap.cpp:152-165` (`processRecord`).
 *
 * The 16-byte trailer at the end of the layout table is:
 *   [MAGIC1:4 | VERSION:2 | TABLE_LEN:2 | NUM_REG:2 | PSIZE_LOG2:2 | MAGIC2:4]
 * (all little-endian). Region records precede the trailer in the same page:
 *   [ID:1 | HT:1 | REG_PAGE:2 | REG_LEN:4 | HASH_DATA:8]
 *
 * MAGIC1 = 0x597F30FE, MAGIC2 = 0xC1B1D79D (from addlayouttable.py).
 */
const UPY_MAGIC1 = new Uint8Array([0xfe, 0x30, 0x7f, 0x59]); // LE 0x597F30FE
const UPY_MAGIC2 = new Uint8Array([0x9d, 0xd7, 0xb1, 0xc1]); // LE 0xC1B1D79D

/**
 * Region IDs used by `addlayouttable.py`:
 *   1 = SoftDevice
 *   2 = MicroPython runtime (HASH_PTR — codal stores CRC32 of version string)
 *   3 = Filesystem (HASH_NONE — codal stores 8 zero bytes)
 *
 * The codal partial flashing service maps these to `memoryMap[id - 1]` (see
 * `MicroBitMemoryMap.cpp:212`). So the widget's `Region.Dal` query (slot 1
 * = id 2) returns the MicroPython runtime hash, and the widget's
 * `Region.MakeCode` query (slot 2 = id 3) returns the filesystem hash.
 */
const UPY_REGION_RUNTIME = 2;
const UPY_REGION_FS = 3;

/** Codal-MicroPython layout-table hash type codes (from addlayouttable.py). */
const UPY_HASH_NONE = 0;
const UPY_HASH_DATA = 1;
const UPY_HASH_POINTER = 2;

interface UpyLayoutRecord {
  id: number;
  ht: number;
  startAddr: number;
  endAddr: number;
  /** Raw 8 bytes from the layout table — interpretation depends on ht. */
  hashData: Uint8Array;
}

/**
 * Standard CRC-32 (polynomial 0xEDB88320, initial 0xFFFFFFFF, final XOR).
 * Bit-by-bit implementation matching codal's `crc32_compute` byte-for-byte
 * — see `codal-microbit-nrf5sdk/.../crc32/crc32.c`. Used to resolve
 * HASH_POINTER records that store a flash address whose content (the
 * MicroPython version string) the device CRCs at boot.
 */
function crc32Compute(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (~crc) >>> 0;
}

/**
 * Resolve a HASH_POINTER record to the device-side 8-byte hash codal will
 * compute and expose via the partial-flashing REGION_INFO response.
 *
 * The hash_data bytes are interpreted as `[uint32_LE pointer, uint32_LE 0]`
 * (see addlayouttable.py REGION_HASH_PTR path). At runtime codal does:
 *   `hash[0] = crc32(*pointer); hash[1] = 0;`
 * where `*pointer` is the null-terminated version string at that flash
 * address. We read those bytes out of the hex's memory map, CRC them, and
 * pack into the same 8-byte layout.
 *
 * Returns null if the pointer can't be resolved (e.g. address not present
 * in the hex's binary — would indicate a malformed image).
 */
function resolvePointerHash(map: ReturnType<typeof MemoryMap.fromHex>, record: UpyLayoutRecord): Uint8Array | null {
  const ptr =
    record.hashData[0] | (record.hashData[1] << 8) |
    (record.hashData[2] << 16) | (record.hashData[3] << 24);
  // Match codal's MAX_STRING_LENGTH cap (currently 256 in
  // MicroBitMemoryMap.cpp). Walk until null terminator or cap.
  const MAX_STR = 256;
  const probe = map.slicePad(ptr, MAX_STR, 0xff);
  let n = 0;
  while (n < MAX_STR && probe[n] !== 0x00) n++;
  if (n === 0) return null;
  const crc = crc32Compute(probe.subarray(0, n));
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, crc >>> 0, true);
  // hash[1] (bytes 4-7) stays zero — matches codal.
  return out;
}

/**
 * Parse a MicroPython-format hex (one that bundles
 * `addlayouttable.py` output) for partial flashing.
 *
 * Returns the FS region's bytes as `bin` so the widget's existing
 * write loop streams the filesystem (24 KB for our build) to the device.
 * The MicroPython runtime is not flashed by this path — it's covered by
 * the DAL-hash compatibility check (any runtime version change forces a
 * full Nordic DFU fallback via `BluetoothPartialFlashDalMismatchError`).
 *
 * Note: codal's layout-table records for SD and FS use `HASH_NONE` (8
 * zero bytes). To prevent the widget's "identical hash → skip flash"
 * shortcut from no-op'ing every MicroPython flash, we synthesise a
 * deterministic non-zero `makeCodeHash` from the FS bytes' length + first
 * 4 bytes — guaranteed to differ from the device's all-zero FS hash on
 * any actually-flashable run. (Same-content re-flash will re-write the
 * 24 KB FS, which is ~3 s at partial-flashing throughput.)
 */
export function parseMicroPythonHex(hex: string): ParsedHex {
  const map = MemoryMap.fromHex(hex);

  // Find the layout-table trailer: 16-byte window with MAGIC1 at offset 0
  // and MAGIC2 at offset 12, validated against three additional invariants
  // that the addlayouttable.py output guarantees but a coincidental bytes
  // match inside the runtime binary will fail:
  //
  //   1. The trailer's last byte ends exactly on a 4-KB page boundary.
  //      (addlayouttable.py aligns the table to end-of-page so codal can
  //      "quickly and easily" search for it — codal scans page-aligned.)
  //   2. TABLE_LEN ≤ 256 — that's ≤ 16 region records, more than enough for
  //      any realistic firmware layout (we ship 3).
  //   3. NUM_REG ≤ 16 — matches (2).
  //
  // Without these, the runtime binary's 305 KB of code regularly contains
  // 4-byte byte sequences that happen to match MAGIC1 + MAGIC2 at the
  // right separation, producing nonsense "trailers" with garbage
  // TABLE_LEN / NUM_REG values.
  for (const [segStart, bytes] of map) {
    const u8: Uint8Array = bytes;
    for (let i = 0; i + 16 <= u8.length; i += 16) {
      if (
        u8[i] === UPY_MAGIC1[0] && u8[i + 1] === UPY_MAGIC1[1] &&
        u8[i + 2] === UPY_MAGIC1[2] && u8[i + 3] === UPY_MAGIC1[3] &&
        u8[i + 12] === UPY_MAGIC2[0] && u8[i + 13] === UPY_MAGIC2[1] &&
        u8[i + 14] === UPY_MAGIC2[2] && u8[i + 15] === UPY_MAGIC2[3]
      ) {
        // Invariant 1: trailer ends on a 4-KB page boundary.
        if (((segStart + i + 16) & 0xfff) !== 0) continue;
        const tableLen = u8[i + 6] | (u8[i + 7] << 8);
        const numReg = u8[i + 8] | (u8[i + 9] << 8);
        // Invariants 2 + 3: reasonable size.
        if (tableLen === 0 || tableLen > 256 || numReg === 0 || numReg > 16) continue;
        if (tableLen !== numReg * 16) continue;
        // Region records precede the trailer.
        const recordsStart = i - tableLen;
        if (recordsStart < 0) continue; // trailer too close to start; not real

        const records: UpyLayoutRecord[] = [];
        for (let r = recordsStart; r < i; r += 16) {
          const id = u8[r];
          const ht = u8[r + 1];
          const regPage = u8[r + 2] | (u8[r + 3] << 8);
          const regLen =
            u8[r + 4] | (u8[r + 5] << 8) | (u8[r + 6] << 16) | (u8[r + 7] << 24);
          const startAddr = regPage * 4096; // PSIZE_LOG2 = 12
          records.push({
            id,
            ht,
            startAddr,
            endAddr: startAddr + regLen,
            hashData: u8.slice(r + 8, r + 16),
          });
        }

        const runtime = records.find((r) => r.id === UPY_REGION_RUNTIME);
        const fs = records.find((r) => r.id === UPY_REGION_FS);
        if (!runtime || !fs) continue;

        // Resolve the runtime hash to the same 8 bytes codal exposes via
        // REGION_INFO at runtime. Without this, the DAL-hash check below
        // would always fail (hex stores a pointer; device returns a CRC).
        let runtimeDeviceHash: Uint8Array;
        if (runtime.ht === UPY_HASH_POINTER) {
          const resolved = resolvePointerHash(map, runtime);
          if (!resolved) continue; // pointer didn't dereference cleanly — skip
          runtimeDeviceHash = resolved;
        } else if (runtime.ht === UPY_HASH_DATA || runtime.ht === UPY_HASH_NONE) {
          runtimeDeviceHash = runtime.hashData;
        } else {
          continue; // unknown hash type — surface as InvalidHex below
        }

        // Extract FS bytes from the hex's memory map.
        // slicePad fills any unprogrammed gaps with 0xFF (flash-erased state)
        // so the device's per-page erase-only-if-needed logic stays cheap.
        const fsBytes = map.slicePad(fs.startAddr, fs.endAddr - fs.startAddr, 0xff);

        // Synthesise a non-zero makeCodeHash so the widget's hash-compare
        // shortcut never short-circuits. (FS HASH_NONE on device is 8
        // zero bytes — see codal MicroBitMemoryMap processRecord.)
        const synthetic = new Uint8Array(8);
        const dv = new DataView(synthetic.buffer);
        dv.setUint32(0, fsBytes.length >>> 0, true);
        // first 4 bytes of FS as a content fingerprint
        for (let k = 0; k < 4 && k < fsBytes.length; k++) {
          synthetic[4 + k] = fsBytes[k];
        }
        // guarantee non-zero even if FS is empty/all-FF
        if (synthetic.every((b) => b === 0)) synthetic[0] = 0x01;

        return {
          bin: fsBytes,
          map,
          magicOffset: 0,
          baseAddr: fs.startAddr,
          // Device's Region.Dal (slot 1, codal index 1) returns the
          // MicroPython runtime hash. For ht=HASH_POINTER (the default in
          // addlayouttable.py for the runtime region), codal CRCs the
          // version string pointed to by hashData[0..4]. We mirror that
          // computation above in resolvePointerHash() so the comparison
          // matches when the device runs the same runtime build.
          dalHash: runtimeDeviceHash,
          makeCodeHash: synthetic,
          kind: 'micropython',
        };
      }
    }
  }
  throw new BluetoothPartialFlashInvalidHexError();
}

/**
 * Try the MakeCode parser first; on `BluetoothPartialFlashInvalidHexError`,
 * fall back to MicroPython. If both throw, surface a single
 * `BluetoothPartialFlashInvalidHexError` mentioning both formats.
 */
function parseHexForPartialFlash(hex: string): ParsedHex {
  try {
    return parseMakeCodeHex(hex);
  } catch (e) {
    if (!(e instanceof BluetoothPartialFlashInvalidHexError)) throw e;
  }
  try {
    return parseMicroPythonHex(hex);
  } catch (e) {
    if (e instanceof BluetoothPartialFlashInvalidHexError) {
      throw new BluetoothPartialFlashInvalidHexError();
    }
    throw e;
  }
}

/**
 * Every image in the file that partial flashing can write: the one of a plain
 * hex, or those of a Universal Hex (mini 1/2 and mini 3). Which of them fits
 * is only known once the device has reported its DAL hash. An image without
 * partial-flash data is left out; without any, the file is an invalid hex.
 */
export function parseImagesForPartialFlash(hex: string): ParsedHex[] {
  const parsed: ParsedHex[] = [];
  for (const image of hexImages(hex)) {
    try {
      parsed.push(parseHexForPartialFlash(image));
    } catch (e) {
      if (!(e instanceof BluetoothPartialFlashInvalidHexError)) throw e;
    }
  }
  if (parsed.length === 0) throw new BluetoothPartialFlashInvalidHexError();
  return parsed;
}

// ---- Session ---------------------------------------------------------------

interface PfStatus { version: number; mode: number; }
interface PfRegion { id: number; start: number; end: number; hash: Uint8Array; }

interface PartialFlashOptions {
  onProgress?: (progress: number) => void;
  signal?: AbortSignal;
  progressUpdateMs?: number;
  /**
   * After issuing a reset-into-pairing command, the device disconnects and
   * needs to be reconnected. The caller must reconnect the GATT server and
   * re-discover services; we'll receive a fresh server via this callback.
   */
  reconnect?: () => Promise<BluetoothRemoteGATTServer | null>;
}

class BluetoothPartialFlashSession {
  private characteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private pendingResponse: ((data: Uint8Array) => void) | null = null;
  private aborted = false;

  constructor(private server: BluetoothRemoteGATTServer) {}

  async run(hex: string, opts: PartialFlashOptions = {}): Promise<void> {
    const onProgress = opts.onProgress ?? (() => {});
    const log = pfLog;

    if (opts.signal) {
      if (opts.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      opts.signal.addEventListener('abort', () => { this.aborted = true; });
    }

    const images = parseImagesForPartialFlash(hex);
    for (const image of images) {
      log(`parsed hex: bin=${image.bin.length} bytes, base=0x${image.baseAddr.toString(16)}`);
    }

    await this.openCharacteristic();

    let status = await this.requestStatus();
    log(`status: version=${status.version} mode=${status.mode}`);

    // DAL region — must match the hex's expected DAL hash. Of a Universal Hex,
    // the image whose hash matches is the one for this device.
    const dal = await this.requestRegion(Region.Dal);
    log(`DAL on device: 0x${dal.start.toString(16)}-0x${dal.end.toString(16)} hash=${hexFmt(dal.hash)} / file hash=${images.map((i) => hexFmt(i.dalHash)).join(' | ')}`);

    // Defensive check: the partial-flash GATT service can be present on a
    // device whose firmware never wrote a memory-map layout table (e.g.
    // blocks-runtime built without addlayouttable.py — verified 2026-05-21).
    // In that case REGION_INFO returns start=0, end=0, hash=0..0 for both
    // regions; the all-zero hash will fail arraysEqual against any real
    // hex hash anyway, but we shortcut here with a clearer error so the
    // dispatcher's DFU fallback fires unambiguously. Without this guard,
    // edge cases where the hex's own dalHash also happens to be
    // all-zero (or a partial-flash session gets confused by the empty
    // ranges later in the protocol) would silently no-op and leave the
    // wrong app on the device.
    if (dal.start === 0 && dal.end === 0) {
      log('DAL region reports zero range — device has no partial-flash layout table');
      throw new BluetoothPartialFlashNoLayoutTableError();
    }

    const parsed = images.find((i) => arraysEqual(dal.hash, i.dalHash));
    if (!parsed) {
      throw new BluetoothPartialFlashDalMismatchError();
    }

    const mc = await this.requestRegion(Region.MakeCode);
    log(`MC on device: 0x${mc.start.toString(16)}-0x${mc.end.toString(16)} hash=${hexFmt(mc.hash)} / file hash=${hexFmt(parsed.makeCodeHash)}`);

    if (mc.start === 0 && mc.end === 0) {
      log('MakeCode region reports zero range — partial-flash layout table malformed');
      throw new BluetoothPartialFlashNoLayoutTableError();
    }

    // The hashes can be a stale MakeCode program's that a full flash left
    // behind the running program (see deviceLayoutMatchesImage). Checked
    // before the identical-hash shortcut, which would otherwise skip the
    // flash just as silently.
    if (!deviceLayoutMatchesImage(parsed, dal, mc)) {
      log(`layout on device doesn't fit the file: runtime ends at 0x${dal.end.toString(16)}, MakeCode marker at 0x${mc.start.toString(16)}, file expects the marker at 0x${parsed.baseAddr.toString(16)} — stale layout table of an earlier program`);
      throw new BluetoothPartialFlashStaleLayoutError();
    }

    if (arraysEqual(mc.hash, parsed.makeCodeHash)) {
      // Identical code — just reset into application mode to mirror USB
      // drag-and-drop behaviour.
      log('identical hash — resetting into application mode');
      await this.writeNoNotify(new Uint8Array([Cmd.Reset, Mode.Application]));
      onProgress(1);
      return;
    }

    // The partial-flashing service can only write flash while the device is
    // in pairing mode. Reboot+reconnect if currently in application mode.
    if (status.mode !== Mode.Pairing) {
      log('device in application mode — switching to pairing mode');
      status = await this.switchToPairingMode(opts.reconnect);
    }

    // Write data: 4 BLE packets per 64-byte block, ack after each block.
    //
    // The streamed length comes from partialFlashLength: for MakeCode the end
    // of the hex's data inside the device's region, for MicroPython the whole
    // region; both rounded up to a 64-byte block and never past the region.
    // Each block is sliced 0xFF-padded by absolute address via map.slicePad
    // so gaps and the tail of the last block are 0xFF (flash-erased state).
    const startAddr = mc.start;
    const regionBytes = Math.max(0, mc.end - mc.start);
    const totalBytes = partialFlashLength(parsed, mc);
    const totalBlocks = Math.max(1, totalBytes / 64);
    let offset = 0;
    let packetNumber = 0;
    let chunkDelayMs = 0;
    let lastReport = 0;
    const updateMs = opts.progressUpdateMs ?? 100;
    const streamStartedAt = Date.now();
    let outOfOrderCount = 0;
    let maxChunkDelayMs = 0;
    log(`partial-flash stream: ${totalBytes}B of region=${regionBytes}B (${totalBlocks} blocks @ 64B, 4 packets/block)`);

    // Serial one-ack-per-block. Reliable: writeWithoutResponse has no
    // backpressure, and a write-ahead window overran the device RX during the
    // per-block flash-burn, silently dropping packets → ack timeout → the
    // whole flash failed mid-stream and the firmware's flashIncomplete flag
    // (set on first FLASH_DATA, cleared only at END_OF_TRANSMISSION) left the
    // mini booting into BLE mode instead of the program (HW Mini 3,
    // 2026-06-07). Keep it strictly serial; optimise only with HW proof.
    while (offset < totalBytes) {
      if (this.aborted) throw new DOMException('Aborted', 'AbortError');
      const blockAddr = startAddr + offset;
      // 0xFF-pad short/trailing blocks (flash-erased state).
      const block = parsed.map.slicePad(blockAddr, 64, 0xff);

      const packets = buildFlashPackets(blockAddr, packetNumber, block);
      // Write the first 3 packets, then ARM the block-ack resolver BEFORE the
      // 4th (final) packet so a fast notification isn't dropped into a 5 s
      // timeout.
      for (let i = 0; i < 3; i++) {
        if (chunkDelayMs > 0) await delay(chunkDelayMs);
        await this.writeNoNotify(packets[i]);
      }
      const ackPromise = this.waitForResponse(5000, 'flash-block-ack');
      if (chunkDelayMs > 0) await delay(chunkDelayMs);
      await this.writeNoNotify(packets[3]);

      const ack = await ackPromise;
      if (ack[0] !== Cmd.FlashData) {
        throw new Error(`expected FLASH_DATA ack, got 0x${ack[0].toString(16)}`);
      }
      if (ack[1] === FlashAck.OutOfOrder) {
        chunkDelayMs = Math.min(chunkDelayMs + 10, 75);
        outOfOrderCount++;
        if (chunkDelayMs > maxChunkDelayMs) {
          maxChunkDelayMs = chunkDelayMs;
          log(`OutOfOrder ack at offset ${offset} — backing off, chunkDelay now ${chunkDelayMs}ms (×4/block)`);
        }
        packetNumber += 4;
        continue;
      }
      if (ack[1] !== FlashAck.Written) {
        throw new Error(`unexpected flash ack 0x${ack[1].toString(16)}`);
      }

      chunkDelayMs = Math.max(chunkDelayMs - 1, 0);
      offset += 64;
      packetNumber = (packetNumber + 4) & 0xff;

      const now = Date.now();
      if (now - lastReport >= updateMs) {
        onProgress(Math.min(offset / totalBytes, 1));
        lastReport = now;
      }
    }

    const elapsedMs = Date.now() - streamStartedAt;
    const kbps = totalBytes > 0 ? (totalBytes / 1024) / (elapsedMs / 1000) : 0;
    log(
      `partial-flash stream done: ${totalBytes}B in ${(elapsedMs / 1000).toFixed(1)}s (${kbps.toFixed(1)} KB/s) — OutOfOrder=${outOfOrderCount}, maxChunkDelay=${maxChunkDelayMs}ms`,
    );
    log('end of transmission');
    await this.writeNoNotify(new Uint8Array([Cmd.EndOfTransmission]));
    onProgress(1);
  }

  /** Release listeners. Safe to call even if the GATT server is gone. */
  async dispose(): Promise<void> {
    if (this.characteristic) {
      try {
        this.characteristic.removeEventListener('characteristicvaluechanged', this.onNotify);
        await this.characteristic.stopNotifications().catch(() => undefined);
      } catch { /* connection may already be torn down */ }
      this.characteristic = null;
    }
  }

  private async openCharacteristic(serviceTimeoutMs = 4000): Promise<void> {
    let service: BluetoothRemoteGATTService;
    try {
      service = await withTimeout(
        this.server.getPrimaryService(PARTIAL_FLASH_SERVICE_UUID),
        serviceTimeoutMs,
        'getPrimaryService(partial-flashing)',
      );
    } catch (err) {
      // Service hidden, or Chrome's GATT call hung on a stale cache. Either
      // way, surface as ServiceMissing so the caller can retry with a
      // refresh+reconnect. Which of the two it was shows in the log.
      pfLog(`getPrimaryService(partial-flashing) failed: ${describeError(err)}`);
      throw new BluetoothPartialFlashServiceMissingError();
    }
    const ch = await withTimeout(
      service.getCharacteristic(PARTIAL_FLASH_CHAR_UUID),
      3000,
      'getCharacteristic(partial-flashing)',
    );
    await withTimeout(ch.startNotifications(), 3000, 'startNotifications');
    ch.addEventListener('characteristicvaluechanged', this.onNotify);
    this.characteristic = ch;
  }

  private onNotify = (ev: Event): void => {
    const ch = ev.target as BluetoothRemoteGATTCharacteristic;
    const value = ch.value;
    if (!value) return;
    const u8 = new Uint8Array(value.buffer.slice(0));
    const cb = this.pendingResponse;
    if (cb) {
      this.pendingResponse = null;
      cb(u8);
    }
  };

  private async writeNoNotify(payload: Uint8Array): Promise<void> {
    if (!this.characteristic) throw new Error('not connected');
    // 3 s ceiling. writeValueWithoutResponse can hang silently when the
    // GATT view is stale (Chrome caches across reconnects); without a
    // timeout the whole flash sits at the same progress percentage forever.
    const ch = this.characteristic as BluetoothRemoteGATTCharacteristic & {
      writeValueWithoutResponse?: (b: BufferSource) => Promise<void>;
    };
    // TS 5.x narrows Uint8Array's ArrayBufferLike to potentially include
    // SharedArrayBuffer, which BufferSource doesn't accept. Cast at the
    // boundary — the underlying buffer here is always a regular ArrayBuffer.
    const buf = payload as unknown as BufferSource;
    if (ch.writeValueWithoutResponse) {
      await withTimeout(ch.writeValueWithoutResponse(buf), 3000, 'writeValueWithoutResponse');
    } else {
      await withTimeout(this.characteristic.writeValue(buf), 3000, 'writeValue');
    }
  }

  private waitForResponse(timeoutMs: number, label: string): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      const resolver = (data: Uint8Array) => { clearTimeout(t); resolve(data); };
      const t = setTimeout(() => {
        // Clear only our own resolver: a later request may have taken over.
        if (this.pendingResponse === resolver) this.pendingResponse = null;
        reject(new Error(`timeout waiting for ${label}`));
      }, timeoutMs);
      this.pendingResponse = resolver;
    });
  }

  /**
   * Whether the device still answers a STATUS request on the current link
   * within `timeoutMs`. Used while waiting for a reset to show: a mini that
   * answers has not restarted.
   */
  private async answersStatus(timeoutMs: number): Promise<boolean> {
    const resp = this.waitForResponse(timeoutMs, 'status-probe');
    resp.catch(() => undefined);
    try {
      await this.writeNoNotify(new Uint8Array([Cmd.Status]));
      await resp;
      return true;
    } catch {
      return false;
    }
  }

  private async requestStatus(): Promise<PfStatus> {
    // Arm the resolver before the write (see flash-block-ack note) so a fast
    // status notification isn't dropped into a 3 s timeout.
    const respPromise = this.waitForResponse(3000, 'status');
    await this.writeNoNotify(new Uint8Array([Cmd.Status]));
    const data = await respPromise;
    if (data[0] !== Cmd.Status) {
      throw new Error(`expected STATUS, got 0x${data[0].toString(16)}`);
    }
    return { version: data[1], mode: data[2] };
  }

  private async requestRegion(regionId: number): Promise<PfRegion> {
    // Arm the resolver before the write (see flash-block-ack note).
    const respPromise = this.waitForResponse(3000, `region-${regionId}`);
    await this.writeNoNotify(new Uint8Array([Cmd.RegionInfo, regionId]));
    const data = await respPromise;
    if (data[0] !== Cmd.RegionInfo) {
      throw new Error(`expected REGION_INFO, got 0x${data[0].toString(16)}`);
    }
    return {
      id: data[1],
      start: ((data[2] << 24) | (data[3] << 16) | (data[4] << 8) | data[5]) >>> 0,
      end: ((data[6] << 24) | (data[7] << 16) | (data[8] << 8) | data[9]) >>> 0,
      hash: data.slice(10, 18),
    };
  }

  /**
   * Restart the mini into pairing mode and reconnect to it there. Resolves
   * with the status read over the new link, once that reports pairing mode.
   */
  private async switchToPairingMode(
    reconnect: PartialFlashOptions['reconnect'],
  ): Promise<PfStatus> {
    if (!reconnect) {
      throw new Error('device in application mode — caller must supply reconnect()');
    }
    const log = pfLog;
    // A second round covers a reset command that got lost although the link
    // dropped for another reason: the mini is then back in application mode.
    for (let round = 1; round <= T.modeSwitchRounds; round++) {
      await this.resetIntoPairingMode();
      await this.dispose();
      await delay(T.rebootMs);
      await this.reconnectInPairingMode(reconnect);
      const status = await this.requestStatus();
      log(`post-reconnect status: version=${status.version} mode=${status.mode}`);
      if (status.mode === Mode.Pairing) return status;
      log('device is still in application mode after the reconnect');
    }
    throw new Error('Calliope did not enter pairing mode');
  }

  /**
   * Send RESET-into-pairing and wait until the link is gone.
   *
   * The mini restarts at once, without ending the link (NVIC_SystemReset), so
   * the browser only notices once the link's supervision timeout has run out:
   * the mini asks for 4 s, and on Windows it can take longer. Sending the
   * command again before that went into a link that was already dead; the
   * disconnect then seemed to answer the second command, and the reconnect
   * that followed sometimes found no partial-flashing service. So before
   * sending it again, ask whether the mini still answers: only one that does
   * never got the command (Chrome reports writes as done that never reached
   * the device).
   */
  private async resetIntoPairingMode(): Promise<void> {
    const device = this.server.device;
    const log = pfLog;
    let dropped = false;
    const onDrop = () => { dropped = true; };
    device.addEventListener('gattserverdisconnected', onDrop);
    const gone = () => dropped || !device.gatt?.connected;
    try {
      for (let attempt = 1; attempt <= T.resetAttempts; attempt++) {
        const writtenAt = Date.now();
        const since = () => `${Date.now() - writtenAt} ms`;
        try {
          await this.writeNoNotify(new Uint8Array([Cmd.Reset, Mode.Pairing]));
          log(`reset-into-pairing written (attempt ${attempt})`);
        } catch (err) {
          log(`reset-into-pairing write failed: ${(err as Error).message}`);
        }
        if (await waitUntil(gone, T.resetDisconnectMs)) {
          log(`device acknowledged reset by disconnecting after ${since()}`);
          return;
        }
        if (await this.answersStatus(T.resetProbeMs)) {
          if (gone()) {
            log(`device disconnected after ${since()}`);
            return;
          }
          log(`device still answers ${since()} after the reset command — sending it again`);
          continue;
        }
        if (gone()) {
          log(`device disconnected after ${since()}`);
          return;
        }
        log(`device stopped answering — waiting for the browser to notice the dropped link`);
        if (await waitUntil(gone, Math.max(0, T.linkLossMs - (Date.now() - writtenAt)))) {
          log(`device disconnected after ${since()}`);
          return;
        }
        // The mini is restarting, but the browser still holds the old link.
        // Drop it ourselves so the reconnect starts afresh.
        log(`no disconnect after ${since()} although the device stopped answering — dropping the link`);
        try { device.gatt?.disconnect(); } catch { /* already gone */ }
        return;
      }
      throw new Error(
        `Calliope did not switch to pairing mode (it still answered after ${T.resetAttempts} reset commands)`,
      );
    } finally {
      device.removeEventListener('gattserverdisconnected', onDrop);
    }
  }

  /**
   * Reconnect after the restart and open the partial-flashing service. The
   * service may not show on the first link after the restart (discovery that
   * hangs or comes back without it); then drop that link, wait, and connect
   * again, a few times, before giving up. Each try is cheap next to the full
   * DFU that giving up leads to.
   */
  private async reconnectInPairingMode(
    reconnect: NonNullable<PartialFlashOptions['reconnect']>,
  ): Promise<void> {
    const log = pfLog;
    let lastErr: unknown = null;
    for (let i = 0; i < T.serviceTries.length; i++) {
      if (i > 0) {
        const wait = T.serviceTries[i];
        log(`reconnecting again in ${wait} ms (try ${i + 1}/${T.serviceTries.length})`);
        await this.dispose();
        try { this.server.disconnect(); } catch { /* already gone */ }
        await delay(wait);
      }
      const startedAt = Date.now();
      const server = await reconnect();
      if (!server) {
        throw new Error('reconnect callback did not produce a new GATT server');
      }
      this.server = server;
      const connectedAt = Date.now();
      try {
        await this.openCharacteristic(T.serviceTimeoutMs);
        log(
          `partial-flashing service open ${Date.now() - connectedAt} ms after the reconnect` +
          ` (connect took ${connectedAt - startedAt} ms)`,
        );
        return;
      } catch (err) {
        if (!isRetryableFlashError(err)) throw err;
        lastErr = err;
        log(`no partial-flashing service on the new link: ${(err as Error).message}`);
      }
    }
    throw lastErr ?? new BluetoothPartialFlashServiceMissingError();
  }
}

/**
 * Timings of the switch into pairing mode. Exported for the tests, which
 * shorten them; nothing else changes them.
 * @internal
 */
export const pairingSwitchTimings = {
  /** Rounds of reset + reconnect until the mini reports pairing mode. */
  modeSwitchRounds: 2,
  /** Reset commands sent while the mini still answers on the old link. */
  resetAttempts: 3,
  /** How long a reset gets to show as a disconnect before we look closer. */
  resetDisconnectMs: 3500,
  /** How long a mini that has not restarted takes to answer STATUS. */
  resetProbeMs: 1500,
  /**
   * From the reset command, how long the browser may take to notice the
   * dropped link (the supervision timeout: 4 s asked by the mini, more where
   * the central picks its own) before we drop it ourselves.
   */
  linkLossMs: 9000,
  /** Pause after the disconnect, for the mini to come back up. */
  rebootMs: 1200,
  /**
   * Waits before each try to find the partial-flashing service after the
   * restart: none before the first, then longer ones.
   */
  serviceTries: [0, 1500, 3000],
  /**
   * How long service discovery may take on a link right after the restart.
   * The GATT database differs from the one in application mode, so the
   * browser may have to discover it in full.
   */
  serviceTimeoutMs: 8000,
};
const T = pairingSwitchTimings;

// ---- Utilities -------------------------------------------------------------

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

function buildFlashPackets(
  blockAddr: number,
  startPacketNum: number,
  block64: Uint8Array,
): [Uint8Array, Uint8Array, Uint8Array, Uint8Array] {
  // MakeCode's wire layout:
  //   pkt0: [FLASH, addr_hi8, addr_lo8, seq+0]   + bytes[ 0..15]
  //   pkt1: [FLASH, addr_HI8, addr_HM8, seq+1]   + bytes[16..31]
  //   pkt2: [FLASH, 0,        0,        seq+2]   + bytes[32..47]
  //   pkt3: [FLASH, 0,        0,        seq+3]   + bytes[48..63]
  // The full address arrives split across pkt0 (low half) and pkt1 (high half).
  const mk = (b1: number, b2: number, seq: number, payload: Uint8Array) => {
    const out = new Uint8Array(20);
    out[0] = Cmd.FlashData;
    out[1] = b1 & 0xff;
    out[2] = b2 & 0xff;
    out[3] = seq & 0xff;
    out.set(payload, 4);
    return out;
  };
  return [
    mk((blockAddr >> 8) & 0xff, blockAddr & 0xff, startPacketNum, block64.subarray(0, 16)),
    mk((blockAddr >> 24) & 0xff, (blockAddr >> 16) & 0xff, startPacketNum + 1, block64.subarray(16, 32)),
    mk(0, 0, startPacketNum + 2, block64.subarray(32, 48)),
    mk(0, 0, startPacketNum + 3, block64.subarray(48, 64)),
  ];
}

function arraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function hexFmt(a: Uint8Array): string {
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Poll `cond` until it holds (true) or `timeoutMs` have passed (false). */
async function waitUntil(cond: () => boolean, timeoutMs: number, pollMs = 50): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (cond()) return true;
    if (Date.now() >= deadline) return false;
    await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.name && err.name !== 'Error' ? `${err.name}: ${err.message}` : err.message;
  return String(err);
}
