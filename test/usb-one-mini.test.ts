// One Calliope mini at a time on USB: a known mini that gets plugged in
// reconnects on its own only while no mini holds the USB link, and never takes
// over a connected one. Runs the real plug-in handlers (usb.ts
// initJlinkUsbWatch, reconnect-daemon.ts) against a fake `navigator.usb`.
import './browser-globals.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const DAPLINK = { vendorId: 0x0d28, productId: 0x0204, productName: 'Arm Calliope mini V3 CMSIS-DAP' };
const JLINK = { vendorId: 0x1366, productId: 0x1015, productName: 'J-Link' };

class FakeUsb extends EventTarget {
  devices: object[] = [];
  async getDevices(): Promise<object[]> { return this.devices; }
  async requestDevice(): Promise<never> { throw new Error('no picker in tests'); }
  plug(device: object): void {
    this.devices.push(device);
    const ev = new Event('connect') as Event & { device?: object };
    ev.device = device;
    this.dispatchEvent(ev);
  }
  unplug(device: object): void {
    this.devices = this.devices.filter((d) => d !== device);
    const ev = new Event('disconnect') as Event & { device?: object };
    ev.device = device;
    this.dispatchEvent(ev);
  }
}
const fakeUsb = new FakeUsb();
// Before any src/ module loads: state.ts reads WebUSB support at import.
Object.defineProperty(globalThis.navigator, 'usb', { value: fakeUsb, configurable: true });

const { getState, updateState, miniOnUsb, usbAutoConnectAllowed } = await import('../src/state.ts');
const { initJlinkUsbWatch, reconnectKnownDaplink } = await import('../src/usb.ts');
const { installReconnectDaemon } = await import('../src/reconnect-daemon.ts');
const { calliopeLog, clearCalliopeLog } = await import('../src/log.ts');
const { get } = await import('../src/store.ts');

type State = ReturnType<typeof getState>;

const idle = (): State => ({
  ...getState(),
  usbStatus: 'disconnected',
  jlinkUsbStatus: 'disconnected',
  jlinkSerialStatus: 'disconnected',
  bleStatus: 'disconnected',
  flashTransport: undefined,
  userDisconnectedUsb: false,
});

function reset(patch: Partial<State> = {}): void {
  fakeUsb.devices = [];
  updateState(() => ({ ...idle(), ...patch }));
  clearCalliopeLog();
}

const logged = (text: string): boolean => get(calliopeLog).some((e) => e.text.includes(text));
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

initJlinkUsbWatch();
installReconnectDaemon();

test('usbAutoConnectAllowed: only while no mini holds USB and the user did not disconnect', () => {
  const s = idle();
  assert.equal(usbAutoConnectAllowed(s), true);
  // A mini 1/3 (DAPLink) connected, being connected, or flashing.
  assert.equal(usbAutoConnectAllowed({ ...s, usbStatus: 'connected' }), false);
  assert.equal(usbAutoConnectAllowed({ ...s, usbStatus: 'connecting' }), false);
  assert.equal(usbAutoConnectAllowed({ ...s, flashTransport: 'usb' }), false);
  // A mini 2 over its J-Link flash link, its CDC serial, or with its CDC picker open.
  assert.equal(usbAutoConnectAllowed({ ...s, jlinkUsbStatus: 'connected' }), false);
  assert.equal(usbAutoConnectAllowed({ ...s, jlinkSerialStatus: 'connected' }), false);
  assert.equal(usbAutoConnectAllowed({ ...s, jlinkSerialStatus: 'connecting' }), false);
  // "Trennen" on USB.
  assert.equal(usbAutoConnectAllowed({ ...s, userDisconnectedUsb: true }), false);
  // Leftovers that are no connection don't block.
  assert.equal(usbAutoConnectAllowed({ ...s, usbStatus: 'error' }), true);
  assert.equal(usbAutoConnectAllowed({ ...s, jlinkUsbStatus: 'error' }), true);
  // Bluetooth is another link: a mini on Bluetooth doesn't keep USB from connecting.
  assert.equal(usbAutoConnectAllowed({ ...s, bleStatus: 'connected' }), true);
  assert.equal(usbAutoConnectAllowed({ ...s, flashTransport: 'ble' }), true);
});

test('miniOnUsb ignores the user flag; it is about the link alone', () => {
  assert.equal(miniOnUsb({ ...idle(), userDisconnectedUsb: true }), false);
  assert.equal(miniOnUsb({ ...idle(), usbStatus: 'connected' }), true);
});

test('a known mini 2 plugged in with nothing on USB connects, and drops a stale friendly name', async () => {
  reset({ friendlyName: 'tipov', usbDeviceName: 'Arm Calliope mini V3 CMSIS-DAP', calliopeVersion: 'V3' });
  fakeUsb.plug(JLINK);
  await tick();
  const s = getState();
  assert.equal(s.jlinkUsbStatus, 'connected');
  assert.equal(s.calliopeVersion, 'V2');
  assert.equal(s.usbDeviceName, 'Calliope mini 2 (USB)');
  assert.equal(s.friendlyName, undefined);
  fakeUsb.unplug(JLINK);
  assert.equal(getState().jlinkUsbStatus, 'disconnected');
});

test('a mini 2 plugged in next to a connected mini 1/3 does not take over', async () => {
  reset({ usbStatus: 'connected', usbDeviceName: 'Arm Calliope mini V3 CMSIS-DAP', calliopeVersion: 'V3', friendlyName: 'tipov' });
  fakeUsb.plug(JLINK);
  await tick();
  const s = getState();
  assert.equal(s.jlinkUsbStatus, 'disconnected');
  assert.equal(s.usbDeviceName, 'Arm Calliope mini V3 CMSIS-DAP');
  assert.equal(s.calliopeVersion, 'V3');
  assert.equal(s.friendlyName, 'tipov');
  assert.ok(logged('not taking over'));
});

test('a mini 2 plugged in after "Trennen" stays disconnected', async () => {
  reset({ userDisconnectedUsb: true });
  fakeUsb.plug(JLINK);
  await tick();
  assert.equal(getState().jlinkUsbStatus, 'disconnected');
});

test('a mini 1/3 plugged in next to a connected mini 2 does not take over', async () => {
  reset({ jlinkUsbStatus: 'connected', jlinkSerialStatus: 'connected' });
  fakeUsb.plug(DAPLINK);
  await tick();
  assert.ok(logged('Calliope mini 1/3 (DAPLink) on USB, but another mini is connected'));
  assert.ok(!logged('reconnect daemon armed'));
  // And a direct reconnect refuses too, without touching the board.
  assert.equal(await reconnectKnownDaplink(), false);
  assert.equal(getState().usbStatus, 'disconnected');
});

test('a known mini 1/3 plugged in with nothing on USB starts the reconnect', async () => {
  reset();
  fakeUsb.plug(DAPLINK);
  await tick();
  assert.ok(logged('Calliope mini 1/3 (DAPLink) plugged in — reconnecting'));
  assert.ok(logged('USB reconnect daemon armed'));
  // Stop it before its first attempt: "Trennen" halts the daemon.
  updateState((s) => ({ ...s, userDisconnectedUsb: true }));
  assert.ok(logged('USB reconnect daemon stopped: user disconnected'));
});

test('a mini 1/3 plugged in after "Trennen" stays quiet', async () => {
  reset({ userDisconnectedUsb: true });
  fakeUsb.plug(DAPLINK);
  await tick();
  assert.ok(!logged('reconnecting'));
  assert.ok(!logged('reconnect daemon armed'));
});

test('no known mini 1/3 on USB: nothing to reconnect', async () => {
  reset();
  assert.equal(await reconnectKnownDaplink(), false);
});
