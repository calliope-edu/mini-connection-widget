import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAP_REPLY_TIMEOUT_MS,
  DAPLINK_MAX_REOPENS,
  DAPLINK_REOPEN_SETTLE_MS,
  DAPLINK_REOPEN_WINDOW_MS,
  DaplinkReopenPolicy,
  UsbTransferWatch,
  whileAnswering,
  withDeadline,
} from '../src/daplink-watch.ts';

test('a reopen after a transfer error starts well under a second', () => {
  assert.ok(DAPLINK_REOPEN_SETTLE_MS <= 100);
  // A hung DAPLink is noticed, and a failed reopen given up on, within seconds.
  assert.ok(DAP_REPLY_TIMEOUT_MS <= 3_000);
});

test('UsbTransferWatch: quick transfers never count as hung', () => {
  const w = new UsbTransferWatch();
  let now = 1_000;
  for (let i = 0; i < 1_000; i++) {
    const id = w.begin(now);
    now += 1;
    w.end(id);
  }
  assert.equal(w.stalledFor(now), 0);
  assert.equal(w.isHung(now + 60_000), false);
});

test('UsbTransferWatch: a transfer that never returns is hung after DAP_REPLY_TIMEOUT_MS', () => {
  const w = new UsbTransferWatch();
  w.begin(10_000);
  assert.equal(w.isHung(10_000 + DAP_REPLY_TIMEOUT_MS - 1), false);
  assert.equal(w.stalledFor(10_000 + 500), 500);
  assert.equal(w.isHung(10_000 + DAP_REPLY_TIMEOUT_MS), true);
});

test('UsbTransferWatch: the oldest pending transfer decides', () => {
  const w = new UsbTransferWatch();
  const a = w.begin(0);
  w.begin(1_500);
  assert.equal(w.stalledFor(1_600), 1_600);
  w.end(a);
  assert.equal(w.stalledFor(1_600), 100);
  assert.equal(w.isHung(1_600), false);
});

test('UsbTransferWatch: clear forgets what a closed device cancelled', () => {
  const w = new UsbTransferWatch();
  w.begin(0);
  w.clear();
  assert.equal(w.isHung(DAP_REPLY_TIMEOUT_MS * 10), false);
});

test('DaplinkReopenPolicy: an occasional transfer error is reopened every time', () => {
  const p = new DaplinkReopenPolicy();
  // Two errors in 54 s while shaking, as measured — for ten minutes.
  for (let t = 0; t < 600_000; t += 27_000) {
    assert.equal(p.noteFault(t), 'reopen');
    p.noteReopenResult(true);
  }
});

test('DaplinkReopenPolicy: too many reopens in the window end in a replug', () => {
  const p = new DaplinkReopenPolicy();
  for (let i = 0; i < DAPLINK_MAX_REOPENS; i++) {
    assert.equal(p.noteFault(i * 1_000), 'reopen');
    p.noteReopenResult(true);
  }
  assert.equal(p.noteFault(DAPLINK_MAX_REOPENS * 1_000), 'replug');
  // Once the window has passed, reopening is allowed again.
  assert.equal(p.noteFault(DAPLINK_REOPEN_WINDOW_MS + 1_000), 'reopen');
});

test('DaplinkReopenPolicy: a failed reopen means replug until a fresh connection', () => {
  const p = new DaplinkReopenPolicy();
  assert.equal(p.noteFault(0), 'reopen');
  p.noteReopenResult(false);
  assert.equal(p.noteFault(5_000), 'replug');
  assert.equal(p.noteFault(500_000), 'replug');
  p.reset();
  assert.equal(p.noteFault(500_001), 'reopen');
});

test('withDeadline: resolves with the value when in time, timeout otherwise', async () => {
  assert.equal(await withDeadline(Promise.resolve(42), 50), 42);
  assert.equal(await withDeadline(new Promise<never>(() => {}), 10), 'timeout');
  await assert.rejects(withDeadline(Promise.reject(new Error('boom')), 50), /boom/);
  // A rejection after the deadline does not surface as unhandled.
  const late = new Promise<never>((_r, rej) => setTimeout(() => rej(new Error('late')), 20));
  assert.equal(await withDeadline(late, 5), 'timeout');
  await new Promise((r) => setTimeout(r, 30));
});

test('whileAnswering: a slow operation that keeps getting replies runs to its end', async () => {
  const w = new UsbTransferWatch();
  let t = 0;
  const op = (async () => {
    // Twenty transfers of 5 ms each, but time runs 200 ms per transfer:
    // 4 s in all, each one answered well within DAP_REPLY_TIMEOUT_MS.
    for (let i = 0; i < 20; i++) {
      const id = w.begin(t);
      await new Promise((r) => setTimeout(r, 5));
      t += 200;
      w.end(id);
    }
    return 'done';
  })();
  assert.equal(await whileAnswering(op, w, 10_000, 2, () => t), 'done');
});

test('whileAnswering: one transfer without reply ends it early', async () => {
  const w = new UsbTransferWatch();
  let t = 0;
  w.begin(0); // never ends
  const op = new Promise<string>(() => {});
  const ticker = setInterval(() => { t += 500; }, 2);
  const result = await whileAnswering(op, w, 10_000, 2, () => t);
  clearInterval(ticker);
  assert.equal(result, 'timeout');
  assert.ok(t >= DAP_REPLY_TIMEOUT_MS);
});

test('whileAnswering: the cap holds even while transfers are answered', async () => {
  const w = new UsbTransferWatch();
  assert.equal(await whileAnswering(new Promise<never>(() => {}), w, 20, 2), 'timeout');
});
