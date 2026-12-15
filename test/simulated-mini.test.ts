import './browser-globals.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

import { getState } from '../src/state.ts';
import { onMlDataFrame, isMlDataRunning } from '../src/ml-usb.ts';
import { ML_CHANNEL, parseMlButton, parseMlInfo, parseMlMotion } from '../src/ml-frame.ts';
import { getRunningProgramType } from '../src/program-type.ts';
import { flashCalliope } from '../src/flash.ts';
import { connectCalliope, disconnectUsbKeepPermission } from '../src/connect.ts';
import type { BlocksFrame } from '../src/blocks-frame.ts';
import {
  ML_DATA_PROGRAM_NAME,
  SIMULATED_FRIENDLY_NAME,
  isSimulatedMiniActive,
  pressSimulatedButton,
  programForFlash,
  setSimulatedProgram,
  setSimulatedUsb,
  startSimulatedMini,
  stopSimulatedMini,
} from '../src/simulated-mini.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

after(() => stopSimulatedMini());

function collectFrames(): { frames: BlocksFrame[]; stop: () => void } {
  const frames: BlocksFrame[] = [];
  const stop = onMlDataFrame((f) => frames.push(f));
  return { frames, stop };
}

test('a flash name tells which program the simulated mini runs next', () => {
  assert.equal(programForFlash(ML_DATA_PROGRAM_NAME), 'ml-data');
  assert.equal(programForFlash('BlocksRuntime'), 'blocks');
  assert.equal(programForFlash('blocks'), 'blocks');
  assert.equal(programForFlash('anything', true), 'blocks');
  assert.equal(programForFlash('my project'), 'unknown');
});

test('on, the simulated mini is a mini 3 on USB streaming the ML data program', async () => {
  const { frames, stop } = collectFrames();
  startSimulatedMini();
  assert.equal(isSimulatedMiniActive(), true);
  const s = getState();
  assert.equal(s.usbStatus, 'connected');
  assert.equal(s.status, 'connected');
  assert.equal(s.calliopeVersion, 'V3');
  assert.equal(s.boardVersion, 'V2');
  assert.equal(s.friendlyName, SIMULATED_FRIENDLY_NAME);
  // Its first ML_INFO arms ml-usb.ts, which reports the program.
  assert.equal(s.programType, 'ml-data');
  assert.equal(isMlDataRunning(), true);

  await sleep(150);
  stop();
  const info = frames.map(parseMlInfo).find(Boolean);
  assert.equal(info?.hardware, 2);
  const motions = frames.map(parseMlMotion).filter(Boolean);
  assert.ok(motions.length >= 3, `expected MOTION every 20 ms, got ${motions.length}`);
  assert.deepEqual(motions.slice(0, 3).map((m) => m!.seq), [0, 1, 2]);
  assert.equal((await getRunningProgramType()).type, 'ml-data');
});

test('a button press sends BUTTON pressed, then released', async () => {
  const { frames, stop } = collectFrames();
  pressSimulatedButton('B', 30);
  await sleep(80);
  stop();
  const buttons = frames.filter((f) => f.channel === ML_CHANNEL.BUTTON).map(parseMlButton);
  assert.deepEqual(buttons, [{ button: 'B', state: 1 }, { button: 'B', state: 0 }]);
});

test('another program stops the stream and is reported at once', async () => {
  setSimulatedProgram('blocks');
  assert.equal(getState().programType, 'blocks');
  assert.equal(isMlDataRunning(), false);
  const { frames, stop } = collectFrames();
  await sleep(60);
  stop();
  assert.equal(frames.length, 0);
  assert.equal((await getRunningProgramType()).type, 'blocks');
});

test('flashCalliope plays a USB flash, then the mini runs what was flashed', async () => {
  const phases = new Set<string>();
  const watch = setInterval(() => {
    const s = getState();
    if (s.flashPhase) phases.add(s.flashPhase);
  }, 20);
  await flashCalliope(':00000001FF\n', ML_DATA_PROGRAM_NAME);
  clearInterval(watch);
  const s = getState();
  assert.equal(s.flashInProgress, false);
  assert.equal(s.flashTransport, undefined);
  assert.equal(s.lastFlashName, ML_DATA_PROGRAM_NAME);
  assert.ok(s.lastFlashAt);
  assert.ok(phases.has('flashing'), `phases seen: ${[...phases].join(', ')}`);
  await sleep(300);
  assert.equal(getState().programType, 'ml-data');
  assert.equal(isMlDataRunning(), true);
});

test('unplugged, the USB link is gone and stays quiet; connect plugs it back in', async () => {
  setSimulatedUsb(false);
  let s = getState();
  assert.equal(s.usbStatus, 'disconnected');
  assert.equal(s.userDisconnectedUsb, true);
  assert.equal(isMlDataRunning(), false);
  await assert.rejects(flashCalliope(':00000001FF\n', 'x'));

  await connectCalliope('usb');
  s = getState();
  assert.equal(s.usbStatus, 'connected');
  assert.equal(s.programType, 'ml-data');

  await disconnectUsbKeepPermission();
  assert.equal(getState().usbStatus, 'disconnected');
  assert.equal(isSimulatedMiniActive(), true);
});

test('off, the simulation leaves the USB link free', () => {
  setSimulatedUsb(true);
  stopSimulatedMini();
  assert.equal(isSimulatedMiniActive(), false);
  assert.equal(getState().usbStatus, 'disconnected');
  assert.equal(isMlDataRunning(), false);
});
