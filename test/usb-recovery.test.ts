import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getState, updateState } from '../src/state.ts';
import { armUsbRecovery, calliopeUsbRecovery, clearUsbRecovery, type UsbRecoveryRung } from '../src/usb-recovery.ts';

function rung(): UsbRecoveryRung {
  let r: UsbRecoveryRung = 'none';
  calliopeUsbRecovery.subscribe((v) => { r = v; })();
  return r;
}

function reset(): void {
  clearUsbRecovery();
  updateState((s) => ({
    ...s,
    usbStatus: 'disconnected',
    bleStatus: 'disconnected',
    jlinkUsbStatus: 'disconnected',
    jlinkSerialStatus: 'disconnected',
    userDisconnectedUsb: false,
  }));
}

test('a dropped DAPLink board arms the recovery ladder', () => {
  reset();
  armUsbRecovery();
  assert.equal(rung(), 'reconnecting');
  clearUsbRecovery();
});

test('a mini 2 (J-Link flash link) connecting clears a running ladder', () => {
  reset();
  armUsbRecovery(); // mini 1/3 was unplugged
  assert.equal(rung(), 'reconnecting');
  updateState((s) => ({ ...s, jlinkUsbStatus: 'connected' })); // mini 2 plugged in
  assert.equal(rung(), 'none');
});

test('the mini 2 CDC serial link alone also counts as connected', () => {
  reset();
  armUsbRecovery();
  updateState((s) => ({ ...s, jlinkSerialStatus: 'connected' }));
  assert.equal(rung(), 'none');
});

test('no ladder is armed while a mini 2 is connected', () => {
  reset();
  updateState((s) => ({ ...s, jlinkUsbStatus: 'connected' }));
  armUsbRecovery();
  assert.equal(rung(), 'none');
  assert.equal(getState().jlinkUsbStatus, 'connected');
  reset();
});
