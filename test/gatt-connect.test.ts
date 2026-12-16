import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectGatt, connectGattStable, startNotificationsPaired } from '../src/gatt-connect.ts';

/** A device whose `connect()` answers with the given errors, then succeeds. */
function fakeDevice(errors: string[]) {
  const gatt = {
    connected: false,
    calls: 0,
    async connect() {
      gatt.calls++;
      const message = errors.shift();
      if (message) throw new DOMException(message, 'NetworkError');
      gatt.connected = true;
      return gatt;
    },
  };
  return { device: { gatt } as unknown as BluetoothDevice, gatt };
}

const IN_PROGRESS = 'Connection already in progress.';

test('an existing link is used as it is', async () => {
  const { device, gatt } = fakeDevice([]);
  gatt.connected = true;
  assert.equal(await connectGatt(device), gatt);
  assert.equal(gatt.calls, 0);
});

test('waits for the link another caller is setting up', async () => {
  const { device, gatt } = fakeDevice([IN_PROGRESS]);
  setTimeout(() => { gatt.connected = true; }, 150);
  assert.equal(await connectGatt(device), gatt);
  assert.equal(gatt.calls, 1);
});

test('connects again when the other attempt brought no link', async () => {
  const { device, gatt } = fakeDevice([IN_PROGRESS, IN_PROGRESS]);
  assert.equal(await connectGatt(device), gatt);
  assert.equal(gatt.calls, 3);
});

test('gives up after the wait, and at once on any other error', async () => {
  await assert.rejects(connectGatt(fakeDevice([IN_PROGRESS, IN_PROGRESS]).device, 0), /already in progress/);
  const { device, gatt } = fakeDevice(['Connection attempt failed.']);
  await assert.rejects(connectGatt(device), /attempt failed/);
  assert.equal(gatt.calls, 1);
});

test('a link that drops at once is set up again', async () => {
  const { device, gatt } = fakeDevice([]);
  const connect = gatt.connect;
  gatt.connect = async () => {
    await connect();
    if (gatt.calls === 1) setTimeout(() => { gatt.connected = false; }, 50);
    return gatt;
  };
  assert.equal(await connectGattStable(device), gatt);
  assert.equal(gatt.calls, 2);
  assert.ok(gatt.connected);
});

/** A characteristic whose `startNotifications()` answers with the given errors, then succeeds. */
function fakeCharacteristic(errors: string[]) {
  const ch = {
    calls: 0,
    async startNotifications() {
      ch.calls++;
      const message = errors.shift();
      if (message) throw new DOMException(message, 'NetworkError');
      return ch;
    },
  };
  return ch as typeof ch & BluetoothRemoteGATTCharacteristic;
}

test('notifications wait for the operating system to finish pairing', async () => {
  const ch = fakeCharacteristic([IN_PROGRESS]);
  await startNotificationsPaired(ch, 3000, 'x');
  assert.equal(ch.calls, 2);
});

test('notifications: a refused pairing is thrown, a hanging call times out', async () => {
  await assert.rejects(startNotificationsPaired(fakeCharacteristic(['Authentication failed.']), 3000, 'x'), /Authentication/);
  await assert.rejects(startNotificationsPaired(fakeCharacteristic([IN_PROGRESS, IN_PROGRESS]), 3000, 'x', 0), /in progress/);
  const hanging = { startNotifications: () => new Promise(() => {}) } as unknown as BluetoothRemoteGATTCharacteristic;
  await assert.rejects(startNotificationsPaired(hanging, 20, 'x'), /timeout: x/);
});
