/**
 * Which full-flash (DFU) path a Calliope mini needs over Bluetooth, and how a
 * flash that dropped half-way is resumed.
 *
 * Two DFU families exist:
 *  - `legacy`: Nordic SDK 8 DFU of the mini 1/2 (`ble-legacy-dfu-web.ts`). The
 *    running program exposes the micro:bit DFU Control service `e95d93b0`; the
 *    Calliope bootloader exposes the legacy DFU service re-based to `e95d1530`.
 *  - `secure`: Nordic Secure DFU of the mini 3 (`ble-dfu-web.ts`), service
 *    `0xfe59` both in the program (buttonless) and in the bootloader.
 *
 * Kept free of browser and widget state so the routing can be unit-tested.
 */
import { BluetoothDfuServiceMissingError } from './ble-dfu-web';
import { SERVICE_UUIDS } from './ble-state';

export type BleDfuFamily = 'legacy' | 'secure';

export interface BleDfuRoute {
  family: BleDfuFamily;
  /**
   * `true`: the mini already sits in its bootloader, skip the reboot into it.
   * `false`: it runs a program, which has to restart into the bootloader first.
   * `undefined`: let the DFU path find out for itself (Secure DFU probes the
   * characteristics, see `resolveSessionKind` in ble-dfu-web.ts).
   */
  inBootloader: boolean | undefined;
}

/** The services whose presence {@link chooseBleDfuRoute} decides on. */
export const DFU_ROUTE_SERVICES = [
  SERVICE_UUIDS.legacyDfuControl,
  SERVICE_UUIDS.legacyDfu,
  SERVICE_UUIDS.nordicDfu,
] as const;

/**
 * Pick the DFU path from the services the mini exposes, or from the family of
 * a flash that was interrupted (`resume`).
 *
 * A resume never probes: after a drop in the middle of a DFU the mini sits in
 * the bootloader of the family that was flashing it, and only that family's
 * client can talk to it. Probing would get it wrong for a mini 1/2, whose
 * bootloader has neither the program's `e95d93b0` nor the mini 3's `0xfe59`
 * (that misroute ended in "Kein BLE-DFU-Dienst gefunden", measured on a mini 2,
 * 2026-12-16).
 *
 * Order without a resume: the mini 1/2 program's DFU Control comes first (a
 * mini 1/2 program can expose more services than that), then the mini 1/2
 * bootloader, then Secure DFU. `undefined` means no DFU service the browser
 * can reach.
 */
export function chooseBleDfuRoute(
  services: readonly string[],
  resume?: BleDfuFamily,
): BleDfuRoute | undefined {
  if (resume) return { family: resume, inBootloader: true };
  const has = (u: string): boolean => services.some((s) => s.toLowerCase() === u);
  if (has(SERVICE_UUIDS.legacyDfuControl)) return { family: 'legacy', inBootloader: false };
  if (has(SERVICE_UUIDS.legacyDfu)) return { family: 'legacy', inBootloader: true };
  if (has(SERVICE_UUIDS.nordicDfu)) return { family: 'secure', inBootloader: undefined };
  return undefined;
}

// ---- Which family an error came from --------------------------------------

const DFU_FAMILY = Symbol('bleDfuFamily');

/** Mark an error thrown by a DFU path with that path's family, for the resume. */
export function tagDfuFamily<T>(err: T, family: BleDfuFamily): T {
  if (err && typeof err === 'object') {
    try {
      Object.defineProperty(err, DFU_FAMILY, { value: family, configurable: true });
    } catch { /* frozen error object — resume then has to probe */ }
  }
  return err;
}

/** The family {@link tagDfuFamily} put on an error, if any. */
export function dfuFamilyOf(err: unknown): BleDfuFamily | undefined {
  if (!err || typeof err !== 'object') return undefined;
  return (err as { [DFU_FAMILY]?: BleDfuFamily })[DFU_FAMILY];
}

/**
 * Can a DFU that failed with this error be resumed? Yes when the mini got as
 * far as its bootloader: a drop in the middle of the transfer, or a reconnect
 * to the bootloader that ran out of attempts. The bootloader stays there
 * waiting, and a new start command begins the transfer afresh.
 *
 * A {@link BluetoothDfuServiceMissingError} is not resumable: the mini (or its
 * bootloader) offers no DFU service the browser can reach, so trying again
 * changes nothing and the caller falls back to USB.
 */
export function isResumableDfuError(err: unknown): boolean {
  if (err instanceof BluetoothDfuServiceMissingError) return false;
  const msg = (err as Error)?.message ?? '';
  return (
    /GATT disconnected mid-DFU/i.test(msg) ||
    /reconnect.*bootloader/i.test(msg) ||
    /bootloader.*reconnect/i.test(msg)
  );
}
