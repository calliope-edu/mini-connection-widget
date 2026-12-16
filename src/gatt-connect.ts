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
