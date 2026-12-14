import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { CalliopeState } from '../src/state.ts';
import {
	CalliopeHostSignals,
	POST_FLASH_HANDSHAKE_MS,
	type CalliopeHostSignal
} from '../src/host/host-signals.ts';

const state = (s: Partial<CalliopeState> = {}): CalliopeState =>
	({
		usbStatus: 'disconnected',
		jlinkUsbStatus: 'disconnected',
		jlinkSerialStatus: 'disconnected',
		bleStatus: 'disconnected',
		...s
	}) as CalliopeState;

const shown = { ready: true, active: true };

function setup() {
	const sent: CalliopeHostSignal[] = [];
	const signals = new CalliopeHostSignals((signal) => sent.push(signal));
	const types = () => sent.map((s) => s.type);
	const clear = () => sent.splice(0);
	return { signals, sent, types, clear };
}

describe('CalliopeHostSignals', () => {
	beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
	afterEach(() => mock.timers.reset());

	it('sends nothing before the iframe is ready', () => {
		const { signals, types } = setup();
		signals.update(state({ bleStatus: 'connected', programType: 'blocks' }), {
			ready: false,
			active: true
		});
		assert.deepEqual(types(), []);
	});

	it('tells a ready iframe whether it is shown, and again on every change', () => {
		const { signals, sent, clear } = setup();
		signals.update(state(), shown);
		assert.deepEqual(sent, [{ type: 'calliope.setActive', active: true }]);
		clear();
		signals.update(state(), shown);
		assert.deepEqual(sent, []);
		signals.update(state(), { ready: true, active: false });
		assert.deepEqual(sent, [{ type: 'calliope.setActive', active: false }]);
	});

	it('re-handshakes and greets once a mini with the Blocks program connects', () => {
		const { signals, types, clear } = setup();
		signals.update(state(), shown);
		clear();
		signals.update(state({ bleStatus: 'connected' }), shown);
		// the widget has not yet found out what runs on the mini
		assert.deepEqual(types(), ['calliope.rehandshake']);
		clear();
		signals.update(state({ bleStatus: 'connected', programType: 'blocks' }), shown);
		assert.deepEqual(types(), ['calliope.onConnect']);
		clear();
		signals.update(state({ bleStatus: 'connected', programType: 'blocks' }), shown);
		assert.deepEqual(types(), []);
	});

	it('never greets a mini that runs another program', () => {
		const { signals, types } = setup();
		signals.update(state({ usbStatus: 'connected', programType: 'unknown' }), shown);
		assert.ok(!types().includes('calliope.onConnect'));
	});

	it('greets once the editor becomes ready after the mini connected', () => {
		const { signals, types } = setup();
		const mini = state({ bleStatus: 'connected', programType: 'blocks' });
		signals.update(mini, { ready: false, active: true });
		signals.update(mini, shown);
		assert.deepEqual(types(), ['calliope.setActive', 'calliope.rehandshake', 'calliope.onConnect']);
	});

	it('greets again when USB comes on top of Bluetooth', () => {
		const { signals, types, clear } = setup();
		signals.update(state({ bleStatus: 'connected', programType: 'blocks' }), shown);
		clear();
		signals.update(
			state({ bleStatus: 'connected', jlinkSerialStatus: 'connected', programType: 'blocks' }),
			shown
		);
		assert.deepEqual(types(), ['calliope.onConnect']);
	});

	it('forgets a connect that dropped before it became usable', () => {
		const { signals, types, clear } = setup();
		signals.update(state({ bleStatus: 'connected' }), shown);
		signals.update(state(), shown);
		clear();
		signals.update(state({ programType: 'blocks' }), shown);
		assert.deepEqual(types(), []);
	});

	it('re-handshakes a moment after a flash, but not for a flash before it started', () => {
		const { signals, types, clear } = setup();
		const usb = { usbStatus: 'connected' as const, programType: 'blocks' as const };
		signals.update(state({ ...usb, lastFlashAt: 1 }), shown);
		mock.timers.tick(POST_FLASH_HANDSHAKE_MS);
		clear();
		signals.update(state({ ...usb, lastFlashAt: 2 }), shown);
		assert.deepEqual(types(), []);
		mock.timers.tick(POST_FLASH_HANDSHAKE_MS);
		assert.deepEqual(types(), ['calliope.rehandshake']);
	});

	it('re-handshakes after the first flash of a session', () => {
		const { signals, types, clear } = setup();
		const usb = { usbStatus: 'connected' as const, programType: 'blocks' as const };
		signals.update(state(usb), shown);
		clear();
		signals.update(state({ ...usb, lastFlashAt: 5 }), shown);
		mock.timers.tick(POST_FLASH_HANDSHAKE_MS);
		assert.deepEqual(types(), ['calliope.rehandshake']);
	});

	it('drops a pending post-flash handshake on dispose', () => {
		const { signals, types, clear } = setup();
		const usb = { usbStatus: 'connected' as const };
		signals.update(state(usb), shown);
		clear();
		signals.update(state({ ...usb, lastFlashAt: 5 }), shown);
		signals.dispose();
		mock.timers.tick(POST_FLASH_HANDSHAKE_MS);
		assert.deepEqual(types(), []);
	});

	it('asks to re-arm inputs on request', () => {
		const { signals, sent } = setup();
		signals.rearmInputs();
		assert.deepEqual(sent, [{ type: 'calliope.rearmInputs' }]);
	});
});
