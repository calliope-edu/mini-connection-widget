/**
 * `device.gatt.connect()` for the flash paths.
 *
 * The browser rejects a connect while another one to the same device is still
 * running ("Connection already in progress."). The widget, the library and the
 * program probe all connect on their own account, so a flash can run into
 * that; it used to give up on it and ask for USB. The link is about to be
 * there, so wait for it instead.
 */

const POLL_MS = 100;
/** Pause before connecting again when the other attempt brought no link. */
const RETRY_MS = 500;

function isConnectInProgress(err: unknown): boolean {
  return /already in progress/i.test((err as Error)?.message ?? '');
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The connected GATT server of `device`: the existing link, a new one, or the
 * one another caller is just setting up. Any other connect error is thrown as
 * it is, and so is "in progress" once `waitMs` have passed.
 */
export async function connectGatt(
  device: BluetoothDevice,
  waitMs = 10_000,
): Promise<BluetoothRemoteGATTServer> {
  const gatt = device.gatt;
  if (!gatt) throw new Error('BluetoothDevice has no GATT');
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (gatt.connected) return gatt;
    try {
      return await gatt.connect();
    } catch (err) {
      if (!isConnectInProgress(err) || Date.now() >= deadline) throw err;
    }
    const retryAt = Date.now() + RETRY_MS;
    while (!gatt.connected && Date.now() < retryAt) await delay(POLL_MS);
  }
}

/** A link right after a disconnect can drop again within this time. */
const STABLE_MS = 400;
const STABLE_RETRIES_MS = [800, 1500, 2500];

/**
 * Like {@link connectGatt}, but a new link has to hold before it counts. Right
 * after a disconnect the browser may report a connection that the mini drops
 * at once; then, and on a failed connect, this tries again.
 */
export async function connectGattStable(device: BluetoothDevice): Promise<BluetoothRemoteGATTServer> {
  if (device.gatt?.connected) return device.gatt;
  for (let attempt = 0; ; attempt++) {
    try {
      const server = await connectGatt(device);
      await delay(STABLE_MS);
      if (server.connected) return server;
      throw new Error('connection dropped right after connect');
    } catch (err) {
      if (attempt >= STABLE_RETRIES_MS.length) throw err;
      await delay(STABLE_RETRIES_MS[attempt]);
    }
  }
}

/** How long a flash waits for the operating system to finish pairing. */
const PAIRING_WAIT_MS = 20_000;

/**
 * `startNotifications()` for characteristics that need an encrypted link, as
 * the partial-flash and DFU ones of a MakeCode program do. The first access
 * makes the operating system pair, and until that is through the browser
 * answers with the same "Connection already in progress." as a second connect.
 * Waits for the pairing then. `timeoutMs` bounds a call that hangs on a stale
 * GATT view.
 */
export async function startNotificationsPaired(
  characteristic: BluetoothRemoteGATTCharacteristic,
  timeoutMs: number,
  label: string,
  waitMs = PAIRING_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + waitMs;
  let limit = timeoutMs;
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), limit);
    });
    try {
      await Promise.race([characteristic.startNotifications(), timeout]);
      return;
    } catch (err) {
      if (!isConnectInProgress(err) || Date.now() >= deadline) throw err;
    } finally {
      clearTimeout(timer);
    }
    await delay(Math.min(1_000, waitMs));
    // Pairing is under way, perhaps with a prompt for the user to answer.
    limit = Math.max(timeoutMs, deadline - Date.now());
  }
}
