import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pythonBoardId } from '../src/host/python.ts';

test('a mini 1 or 2 gets the nRF51 MicroPython build, a mini 3 the nRF52 one', () => {
  assert.equal(pythonBoardId('V1'), '9900');
  assert.equal(pythonBoardId('V2'), '9900');
  assert.equal(pythonBoardId('V3'), '9903');
  assert.equal(pythonBoardId(undefined), null);
});
