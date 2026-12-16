import './browser-globals.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceLayoutMatchesImage } from '../src/ble-flash-web.ts';

// Measured on a mini 3, 2026-12-16 (docs: "Measured on a real mini 3"). The
// runtime region starts at 0x1c000; its end is the running program's own.
// MakeCode 9 (v0.3.5-calliope-4) has its marker at 0x46000, as the hex says.
const MAKECODE_9 = { kind: 'makecode' as const, baseAddr: 0x46000 };
const MARKER = { start: 0x46000 };

test('MakeCode 9 on the mini, MakeCode 9 in the file: partial flash', () => {
  assert.equal(deviceLayoutMatchesImage(MAKECODE_9, { start: 0x1c000, end: 0x45e84 }, MARKER), true);
});

test('Blocks on the mini, behind it the marker of an earlier MakeCode program: full flash', () => {
  assert.equal(deviceLayoutMatchesImage(MAKECODE_9, { start: 0x1c000, end: 0x3dd04 }, MARKER), false);
});

test('ML data program on the mini, behind it the marker of an earlier MakeCode program: full flash', () => {
  assert.equal(deviceLayoutMatchesImage(MAKECODE_9, { start: 0x1c000, end: 0x3af3c }, MARKER), false);
});

test('marker found somewhere else than where the file puts it: full flash', () => {
  assert.equal(deviceLayoutMatchesImage(MAKECODE_9, { start: 0x1c000, end: 0x45e84 }, { start: 0x47000 }), false);
});

test('a runtime ending exactly on a page boundary has its marker right there', () => {
  const image = { kind: 'makecode' as const, baseAddr: 0x45000 };
  assert.equal(deviceLayoutMatchesImage(image, { start: 0x1c000, end: 0x45000 }, { start: 0x45000 }), true);
});

test('mini 1/2: the marker may lie a page or two after the reported runtime end', () => {
  // The DAL reports __etext; the initialised data follows it in flash, before
  // the 1 KB page with the marker. MakeCode 9's mini 1/2 image has it at 0x34400.
  const image = { kind: 'makecode' as const, baseAddr: 0x34400 };
  assert.equal(deviceLayoutMatchesImage(image, { start: 0x18000, end: 0x34290 }, { start: 0x34400 }), true);
  assert.equal(deviceLayoutMatchesImage(image, { start: 0x18000, end: 0x33b10 }, { start: 0x34400 }), true);
  // Another program's runtime ends far before it.
  assert.equal(deviceLayoutMatchesImage(image, { start: 0x18000, end: 0x2e7a0 }, { start: 0x34400 }), false);
});

test('a runtime reaching past the marker the file expects: full flash', () => {
  assert.equal(deviceLayoutMatchesImage(MAKECODE_9, { start: 0x1c000, end: 0x46010 }, MARKER), false);
});

test('MicroPython states its regions in its own table: nothing to compare', () => {
  const image = { kind: 'micropython' as const, baseAddr: 0x6d000 };
  assert.equal(deviceLayoutMatchesImage(image, { start: 0x1c000, end: 0x6c000 }, { start: 0x6d000 }), true);
});
