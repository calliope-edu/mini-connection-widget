/**
 * A simulated Calliope mini 3 on USB, for dev mode (`advanced`): try the host
 * (Campus, its editors, the KI-Training trainer embedded there) without a
 * device.
 *
 * The simulation sits behind the widget's own state and API rather than
 * beside it: while it is on, `calliopeState` shows a mini 3 on USB
 * (`usbStatus` 'connected'), `flashCalliope` plays a flash with its phases and
 * progress, `getRunningProgramType` reports the simulated program, and the
 * ML data program streams real serial frames through ml-usb.ts, so
 * `onMlDataFrame`, `isMlDataRunning` and the comms log see what a real one
 * sends: MOTION (0x0203) every 20 ms, BUTTON (0x0210) on each change, ML_INFO
 * (0x0200) every second. Bluetooth is not simulated.
 *
 * The program the mini runs follows what is flashed onto it: the ML data
 * program (`ml-data-program`) streams, the Blocks runtime (`blocks…` or a
 * forced full flash) is reported as Blocks, anything else as unknown. The
 * dev panel (SimulatedMiniPanel.svelte) also switches it by hand, plugs the
 * cable in and out, moves the mini and presses its buttons.
 *
 * The simulation lasts for the tab (sessionStorage), so a reload keeps it.
 * Mirrors the simulated Campus of the ml-trainer (`?simulate=campus`,
 * src/device/campusSimulation.ts there), one layer further down.
 */

import { buildBlocksFrame, BLOCKS_RES } from './blocks-frame';
import { ML_CHANNEL, ML_PROGRAM_ID, type MlDataInfo } from './ml-frame';
import { feedMlUsb, resetMlUsb } from './ml-usb';
import { getState, updateState } from './state';
import { appendLog } from './log';
import { friendlyNameFromDeviceId } from './friendly-name';
import { writable, get, type Readable } from './store';

/** What runs on the simulated mini; null for nothing (no program found). */
export type SimulatedProgram = 'ml-data' | 'blocks' | 'unknown' | null;

export type SimulatedMotion = 'still' | 'shake' | 'circle';

export type SimulatedButton = 'A' | 'B';

export interface SimulatedMiniState {
  /** The simulation is on: the widget's USB link is the simulated mini's. */
  active: boolean;
  /** Its USB cable is plugged in. */
  plugged: boolean;
  program: SimulatedProgram;
  motion: SimulatedMotion;
}

/** The name the ml-trainer flashes its ML data program under. */
export const ML_DATA_PROGRAM_NAME = 'ml-data-program';

export const SIMULATED_MINI_NAME = 'Simulated Calliope mini 3';
/** A fixed device id, so the simulated mini always has the same friendly name and pattern. */
const SIMULATED_DEVICE_ID = 0x5eed_c0de;
export const SIMULATED_FRIENDLY_NAME = friendlyNameFromDeviceId(SIMULATED_DEVICE_ID);

const ML_SAMPLE_PERIOD_MS = 20;
const ML_INFO_PERIOD_MS = 1_000;
const LONG_PRESS_MS = 1_500;
const STORAGE_KEY = 'calliope:simulated-mini';

const OFF: SimulatedMiniState = { active: false, plugged: false, program: 'ml-data', motion: 'still' };

const _sim = writable<SimulatedMiniState>(OFF);
export const simulatedMini: Readable<SimulatedMiniState> = { subscribe: _sim.subscribe };

/** True while the simulation is on (plugged in or not). */
export function isSimulatedMiniActive(): boolean {
  return get(_sim).active;
}

function setSim(patch: Partial<SimulatedMiniState>): void {
  _sim.update((s) => ({ ...s, ...patch }));
  persist();
}

function persist(): void {
  if (typeof sessionStorage === 'undefined') return;
  const s = get(_sim);
  try {
    if (s.active) sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ plugged: s.plugged, program: s.program, motion: s.motion }));
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* private mode / quota: the simulation just doesn't survive a reload */
  }
}

function stored(): Omit<SimulatedMiniState, 'active'> | null {
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<SimulatedMiniState>;
    return {
      plugged: v.plugged !== false,
      program: v.program === 'blocks' || v.program === 'unknown' || v.program === null ? v.program : 'ml-data',
      motion: v.motion === 'shake' || v.motion === 'circle' ? v.motion : 'still',
    };
  } catch {
    return null;
  }
}

// ---- Lifecycle --------------------------------------------------------------

/**
 * Turn the simulation on: the mini is plugged in over USB and runs `program`
 * (the ML data program unless said otherwise). The caller closes a real USB
 * link first (connect.ts `startSimulatedMiniSession`).
 */
export function startSimulatedMini(options: Partial<Omit<SimulatedMiniState, 'active'>> = {}): void {
  if (isSimulatedMiniActive()) return;
  _sim.set({ ...OFF, ...options, active: true, plugged: options.plugged ?? true });
  persist();
  appendLog({ direction: 'info', text: 'Simulated Calliope mini on' });
  if (get(_sim).plugged) plugIn();
}

/** True when this tab had the simulation on before a reload. */
export function hasSimulatedMiniToResume(): boolean {
  return stored() !== null;
}

/** Resume a simulation this tab had on before a reload. True when there was one. */
export function resumeSimulatedMini(): boolean {
  if (isSimulatedMiniActive()) return true;
  const s = stored();
  if (!s) return false;
  startSimulatedMini(s);
  return true;
}

/** Turn the simulation off: the simulated mini goes away, the USB link is free for a real one. */
export function stopSimulatedMini(): void {
  if (!isSimulatedMiniActive()) return;
  if (get(_sim).plugged) unplug();
  _sim.set(OFF);
  persist();
  appendLog({ direction: 'info', text: 'Simulated Calliope mini off' });
}

/** Plug the simulated mini's USB cable in or out. */
export function setSimulatedUsb(plugged: boolean): void {
  const s = get(_sim);
  if (!s.active || s.plugged === plugged || getState().flashInProgress) return;
  setSim({ plugged });
  if (plugged) plugIn();
  else unplug();
}

/** Put another program onto the mini, as if it had been flashed elsewhere. */
export function setSimulatedProgram(program: SimulatedProgram): void {
  const s = get(_sim);
  if (!s.active || getState().flashInProgress) return;
  setSim({ program });
  if (s.plugged) runProgram();
}

export function setSimulatedMotion(motion: SimulatedMotion): void {
  setSim({ motion });
}

function plugIn(): void {
  updateState((st) => ({
    ...st,
    usbStatus: 'connected',
    usbDeviceName: SIMULATED_MINI_NAME,
    usbError: undefined,
    userDisconnectedUsb: false,
    calliopeVersion: 'V3',
    boardVersion: 'V2',
    versionAmbiguous: false,
    friendlyName: SIMULATED_FRIENDLY_NAME,
    connectedAt: Date.now(),
  }));
  appendLog({ direction: 'info', text: `Simulated mini plugged in over USB (${SIMULATED_FRIENDLY_NAME})` });
  runProgram();
}

function unplug(): void {
  stopStream();
  updateState((st) => {
    const ble = st.bleStatus === 'connected';
    return {
      ...st,
      usbStatus: 'disconnected',
      usbDeviceName: undefined,
      // A real unplug arms the USB recovery ladder and the reconnect daemon,
      // whose buttons would go for a real device. Keep both quiet: the user
      // plugs the simulated one in again from the panel.
      userDisconnectedUsb: true,
      friendlyName: ble ? st.friendlyName : undefined,
      calliopeVersion: ble ? st.calliopeVersion : undefined,
      boardVersion: ble ? st.boardVersion : undefined,
      connectedAt: ble ? st.connectedAt : undefined,
    };
  });
  appendLog({ direction: 'info', text: 'Simulated mini unplugged' });
}

/** Start what the mini runs now, and say so in the state. */
function runProgram(): void {
  const { program } = get(_sim);
  stopStream();
  if (program === 'ml-data') {
    // ml-usb.ts recognises it from its first ML_INFO and sets programType.
    startStream();
    return;
  }
  const type = program === 'blocks' ? 'blocks' : 'unknown';
  updateState((st) => (st.programType === type ? st : { ...st, programType: type }));
}

// ---- The ML data program ----------------------------------------------------

let sampleTimer: ReturnType<typeof setInterval> | null = null;
let infoTimer: ReturnType<typeof setInterval> | null = null;
let startedAt = 0;
let seq = 0;
const holdTimers = new Map<SimulatedButton, ReturnType<typeof setTimeout>[]>();

function send(type: number, channel: number, data: Uint8Array): void {
  feedMlUsb('daplink', buildBlocksFrame(type, channel, data));
}

function startStream(): void {
  if (sampleTimer) return;
  startedAt = Date.now();
  seq = 0;
  sendInfo();
  sampleTimer = setInterval(sendMotion, ML_SAMPLE_PERIOD_MS);
  infoTimer = setInterval(sendInfo, ML_INFO_PERIOD_MS);
}

function stopStream(): void {
  const was = sampleTimer !== null;
  if (sampleTimer) clearInterval(sampleTimer);
  if (infoTimer) clearInterval(infoTimer);
  sampleTimer = infoTimer = null;
  for (const timers of holdTimers.values()) timers.forEach(clearTimeout);
  holdTimers.clear();
  // The stream watch would otherwise wait 3 s for the next frame, then try to
  // reopen a port that isn't there, and only then give the program up.
  if (was) resetMlUsb('daplink');
}

function int16le(out: Uint8Array, offset: number, value: number): void {
  const v = Math.max(-32768, Math.min(32767, Math.round(value)));
  out[offset] = v & 0xff;
  out[offset + 1] = (v >> 8) & 0xff;
}

/** milli-g for the given motion at `t` ms since the program started (as the ml-trainer's simulation). */
export function simulatedAcceleration(motion: SimulatedMotion, t: number): [number, number, number] {
  // A little sensor noise on every motion, as on the mini.
  const noise = () => Math.round((Math.random() - 0.5) * 16);
  switch (motion) {
    case 'still':
      return [-80 + noise(), 40 + noise(), -990 + noise()];
    case 'shake': {
      const phase = (t / 1000) * 2 * Math.PI * 4;
      return [
        Math.round(1400 * Math.sin(phase)) + noise(),
        Math.round(300 * Math.sin(phase * 0.5)) + noise(),
        -990 + Math.round(400 * Math.cos(phase)) + noise(),
      ];
    }
    case 'circle': {
      const phase = (t / 1000) * 2 * Math.PI * 0.8;
      return [
        Math.round(700 * Math.cos(phase)) + noise(),
        Math.round(700 * Math.sin(phase)) + noise(),
        -700 + noise(),
      ];
    }
  }
}

function sendMotion(): void {
  const [x, y, z] = simulatedAcceleration(get(_sim).motion, Date.now() - startedAt);
  const data = new Uint8Array(7);
  int16le(data, 0, x);
  int16le(data, 2, y);
  int16le(data, 4, z);
  data[6] = seq;
  seq = (seq + 1) & 0xff;
  send(BLOCKS_RES.NOTIFY, ML_CHANNEL.MOTION, data);
}

/** ML_INFO: hardware (2 = mini 3), 'M', protocol, build, period, range, resyncs, lateness, uptime. */
function infoBytes(): Uint8Array {
  const uptime = Math.floor((Date.now() - startedAt) / 1000);
  return Uint8Array.of(2, ML_PROGRAM_ID, 1, 1, ML_SAMPLE_PERIOD_MS, 2, 0, 0, uptime & 0xff, (uptime >> 8) & 0xff);
}

function sendInfo(): void {
  send(BLOCKS_RES.READ, ML_CHANNEL.INFO, infoBytes());
}

function sendButton(button: SimulatedButton, state: 0 | 1 | 2): void {
  if (!sampleTimer) return;
  send(BLOCKS_RES.NOTIFY, ML_CHANNEL.BUTTON, Uint8Array.of(button === 'A' ? 1 : 2, state));
}

/**
 * Press a button and let it go after `holdMs`; held for 1.5 s or longer it
 * reports a long press in between, as the mini does. Only the ML data program
 * reports buttons.
 */
export function pressSimulatedButton(button: SimulatedButton, holdMs = 100): void {
  if (!sampleTimer) return;
  holdTimers.get(button)?.forEach(clearTimeout);
  sendButton(button, 1);
  const timers: ReturnType<typeof setTimeout>[] = [];
  if (holdMs >= LONG_PRESS_MS) timers.push(setTimeout(() => sendButton(button, 2), LONG_PRESS_MS));
  timers.push(setTimeout(() => {
    holdTimers.delete(button);
    sendButton(button, 0);
  }, holdMs));
  holdTimers.set(button, timers);
}

// ---- Program detection ------------------------------------------------------

/**
 * What `getRunningProgramType` reports while the simulated mini is plugged
 * in; null otherwise (the real probes run).
 */
export function simulatedProgramInfo():
  | { type: 'unknown' }
  | { type: 'blocks'; via: 'usb'; protocolVersion: number; hardwareVersion: number }
  | { type: 'ml-data'; via: 'usb'; ml: MlDataInfo }
  | null {
  const s = get(_sim);
  if (!s.active || !s.plugged) return null;
  if (getState().flashInProgress) return { type: 'unknown' };
  if (s.program === 'ml-data' && sampleTimer) {
    const d = infoBytes();
    return {
      type: 'ml-data',
      via: 'usb',
      ml: {
        hardware: d[0],
        protocolVersion: d[2],
        firmwareBuild: d[3],
        samplePeriodMs: d[4],
        rangeG: d[5],
        resyncs: d[6],
        worstLatenessMs: d[7],
        uptimeS: d[8] | (d[9] << 8),
      },
    };
  }
  if (s.program === 'blocks') return { type: 'blocks', via: 'usb', protocolVersion: 2, hardwareVersion: 2 };
  return { type: 'unknown' };
}

/** The program a flash under `name` puts onto the mini. */
export function programForFlash(name: string, forceFullDfu = false): SimulatedProgram {
  if (name === ML_DATA_PROGRAM_NAME) return 'ml-data';
  // ensureBlocksRuntime flashes the Blocks runtime as a full flash, named
  // 'BlocksRuntime' by default ('blocks' in Campus).
  if (forceFullDfu || /^blocks/i.test(name)) return 'blocks';
  return 'unknown';
}

// ---- Flashing ---------------------------------------------------------------

/** How long the simulated transfer takes, phases aside. */
const FLASH_TRANSFER_MS = 2_500;
const FLASH_STEP_MS = 100;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Flash the simulated mini over USB: the phases and progress of a real USB
 * flash, then the mini runs the flashed program. Called by `flashCalliope`
 * (inside its `flashInProgress` window) while the simulation is on. Throws
 * when the cable is out, as a real flash without a link cannot go ahead.
 */
export async function flashSimulatedMini(hex: string, name: string, forceFullDfu = false): Promise<void> {
  if (!get(_sim).plugged) {
    appendLog({ direction: 'error', text: `Simulated mini: not plugged in, "${name}" not flashed` });
    throw new Error('Simulated mini is not plugged in');
  }
  stopStream();
  updateState((st) => ({
    ...st,
    flashTransport: 'usb',
    flashPhase: 'check',
    flashProgress: undefined,
    flashPartial: undefined,
    usbError: undefined,
    lastFlashName: name,
  }));
  appendLog({ direction: 'info', text: `Flashing via USB "${name}" (simulated, ${Math.round(hex.length / 1024)} KB hex)` });
  await sleep(400);
  updateState((st) => ({ ...st, flashPhase: 'prepare' }));
  await sleep(300);
  const steps = FLASH_TRANSFER_MS / FLASH_STEP_MS;
  for (let i = 0; i <= steps; i++) {
    const pct = Math.round((i / steps) * 100);
    updateState((st) => ({ ...st, flashPhase: 'flashing', flashProgress: pct, flashPartial: !forceFullDfu }));
    if (i < steps) await sleep(FLASH_STEP_MS);
  }
  updateState((st) => ({ ...st, flashPhase: 'finalising', flashProgress: 100 }));
  await sleep(300);
  const program = programForFlash(name, forceFullDfu);
  setSim({ program });
  updateState((st) => ({
    ...st,
    flashTransport: undefined,
    flashPhase: undefined,
    flashProgress: undefined,
    flashPartial: undefined,
    lastFlashAt: Date.now(),
  }));
  appendLog({ direction: 'info', text: `Flash finished: ${name} (simulated mini now runs ${program ?? 'nothing'})` });
  // Boots once flashInProgress has fallen (flashCalliope's finally): ml-usb.ts
  // drops what it knew while a flash runs.
  const boot = () => {
    const s = get(_sim);
    if (!s.active || !s.plugged) return;
    if (getState().flashInProgress) setTimeout(boot, 100);
    else runProgram();
  };
  setTimeout(boot, 200);
}
