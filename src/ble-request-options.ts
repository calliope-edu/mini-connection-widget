/**
 * What the widget adds to every `navigator.bluetooth.requestDevice()` call
 * (installed as an intercept in ble.ts): extra optional services, and device
 * chooser filters for a Calliope mini that sits in its bootloader.
 *
 * Kept free of browser state so it can be unit-tested.
 */

/** Calliope mini 1/2 bootloader: legacy DFU, re-based from 00001530 (see ble-legacy-dfu-web.ts). */
export const MINI12_BOOTLOADER_SERVICE = 'e95d1530-251d-470a-a062-fa1922dfa9a8';
/** Calliope mini 3 bootloader: Nordic Secure DFU. */
export const MINI3_BOOTLOADER_SERVICE = 0xfe59;

/**
 * Extra GATT services we declare on every requestDevice call so the
 * browser exposes them after pairing.
 *
 * Web Bluetooth hides services not listed in `optionalServices`/`filters`
 * at request time — even if the device advertises them. Upstream
 * `@microbit/microbit-connection` lists the standard micro:bit profile;
 * we add the Calliope-specific Blocks service so the blocks runtime is
 * visible to:
 *   - the campus blocks-editor bridge (see CalliopeRemoteHost)
 *   - the blocks-runtime detector (program-type.ts)
 * without making the embedder re-prompt the user.
 *
 * Keep this list narrow — every entry shows up in the OS-level pairing
 * prompt on some platforms.
 */
export const EXTRA_OPTIONAL_SERVICES: BluetoothServiceUUID[] = [
  '0b50f3e4-607f-4151-9091-7d008d6ffc5c', // Blocks service (pxt-blocks runtime)
  0x180a, // Device Information Service — Serial Number → friendly-name derivation
  MINI3_BOOTLOADER_SERVICE, // Nordic Semiconductor DFU service (buttonless in app + Secure DFU in bootloader)
  // Partial-flash + UART are usually declared by upstream `@microbit/microbit-connection`,
  // but we declare them ourselves too so the post-connect state classifier
  // (see ble-state.ts) can see them via `getPrimaryServices()` regardless of
  // which version of upstream is installed. Web Bluetooth hides services
  // that weren't declared at requestDevice time even if the device advertises
  // them, so omitting these would make the classifier blind.
  'e97dd91d-251d-470a-a062-fa1922dfa9a8', // CODAL partial-flashing service
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e', // Nordic UART service (CODAL UART)
  // micro:bit DFU Control service (running app) — used to trigger the reboot
  // into the bootloader on mini v1/v2 (write 0x01 to e95d93b1).
  'e95d93b0-251d-470a-a062-fa1922dfa9a8',
  // Calliope mini v1/v2 bootloader legacy-DFU service. NOTE: the stock Nordic
  // legacy DFU UUID 00001530-1212-efde-1523-785feabcd123 is on the Web
  // Bluetooth GATT blocklist (Chrome hides/blocks it), which is why web V1 DFU
  // never worked. The Calliope `v1.0-calliope-webdfu` bootloader re-bases the
  // DFU service to the (non-blocklisted) micro:bit base e95d1530, which we list
  // here so getPrimaryService() can reach it after the reboot.
  MINI12_BOOTLOADER_SERVICE,
];

/**
 * Chooser filters for a mini in its bootloader. It advertises as `DfuTarg`
 * with its DFU service in the advertising data (Calliope's mini 1/2
 * bootloader `e95d1530`, the mini 3 bootloader `0xfe59`), so the name filters
 * for "Calliope mini …" do not list it. Without these, a mini left in the
 * bootloader by an interrupted transfer could not be picked again after a
 * page reload, only rescued over USB. A program never advertises these
 * services (it advertises its name only), so they add bootloaders and nothing
 * else.
 */
export const BOOTLOADER_FILTERS: BluetoothLEScanFilter[] = [
  { services: [MINI12_BOOTLOADER_SERVICE] },
  { services: [MINI3_BOOTLOADER_SERVICE] },
];

/** Does this filter list look for Calliope minis (or micro:bits) by name? */
function isCalliopeChooser(filters: unknown[]): boolean {
  return filters.some((f) => {
    const prefix = (f as { namePrefix?: unknown } | null)?.namePrefix;
    return typeof prefix === 'string' && /^(Calliope mini|BBC micro:bit|uBit)/.test(prefix);
  });
}

const key = (s: BluetoothServiceUUID): string => String(s).toLowerCase();

/**
 * Add our optional services to a requestDevice() call and, when it is the
 * chooser for Calliope minis, the bootloader filters. Other choosers (another
 * device altogether, `acceptAllDevices`) keep their filters as they are.
 */
export function augmentRequestDeviceOptions(opts: unknown): unknown {
  if (!opts || typeof opts !== 'object') return opts;
  const o = opts as {
    optionalServices?: BluetoothServiceUUID[];
    filters?: unknown[];
  } & Record<string, unknown>;
  const existing = Array.isArray(o.optionalServices) ? o.optionalServices : [];
  const known = new Set<string>(existing.map(key));
  const merged = [...existing];
  for (const s of EXTRA_OPTIONAL_SERVICES) {
    if (!known.has(key(s))) {
      merged.push(s);
      known.add(key(s));
    }
  }
  const out: Record<string, unknown> = { ...o, optionalServices: merged };
  if (Array.isArray(o.filters) && isCalliopeChooser(o.filters)) {
    const has = (svc: BluetoothServiceUUID) => o.filters!.some((f) => {
      const services = (f as { services?: unknown } | null)?.services;
      return Array.isArray(services) && services.length === 1 && key(services[0] as BluetoothServiceUUID) === key(svc);
    });
    out.filters = [
      ...o.filters,
      ...BOOTLOADER_FILTERS.filter((f) => !has(f.services![0])),
    ];
  }
  return out;
}
