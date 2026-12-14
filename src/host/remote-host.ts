/**
 * Host-side counterpart to the Blocks editor's `CalliopeRemote` IO class
 * (scratch-vm src/io/calliopeRemote.js) and Snap!'s Calliope library.
 *
 * The editor sends `calliope.read/write/subscribe/unsubscribe` messages to
 * its host: to the page around it when it runs in a frame (Calliope Campus),
 * or to its own window when it runs on its own address with the widget in
 * the page (see `in-page.ts`). This module receives them and forwards to the
 * connected Calliope mini — over BLE GATT when BLE is connected, over USB
 * (Blocks frames) when USB is connected, or just no-ops if neither. Where
 * the answers go is the caller's `post`.
 *
 * Moved here from calliope-campus (src/lib/blocks/calliopeRemoteHost.ts),
 * where the host posted to the editor's iframe; behaviour unchanged.
 *
 * The ml-trainer's ML data program (KI-Training) streams over USB serial on
 * channels of its own (0x02xx), on a mini 3's DAPLink as on a mini 2's
 * J-Link: the widget hands its frames over (`onMlDataFrame`), and a subscribed
 * MOTION or BUTTON channel is relayed frame by frame, never batched or
 * dropped. It needs no NOTIFY_START and hears nothing from the host, so its
 * channels are bookkeeping only here: see `isMlChannel` below.
 *
 * Reads and notifications go back to the iframe as `calliope.readResult`
 * / `calliope.notify`. We never raise errors — when a real device isn't
 * available, reads return empty bytes and writes are dropped silently.
 * From the iframe's POV the puppet stays "connected" forever.
 */

import { calliopeState, getState } from '../state';
import { getConnectedBleDevice } from '../ble';
import {
	BLOCKS_REQ,
	BLOCKS_RES,
	buildBlocksFrame,
	characteristicToChannel,
	type BlocksFrame
} from '../blocks-protocol';
import { sendBlocksDapFrame, onBlocksDapFrame } from '../blocks-dap';
import { onMlDataFrame } from '../ml-usb';
import { isMlChannel } from '../ml-frame';
import { pushProxy } from '../comms';
import { isNativeMode } from '../native-bridge';
import { nativeGattRead, nativeGattWrite, nativeGattSubscribe } from '../native-mode';
import { logBridge } from './log';

// ---- Protocol shapes ------------------------------------------------------

interface ReadMessage {
	type: 'calliope.read';
	serviceId: string | number;
	characteristicId: string | number;
	reqId: number;
}

interface WriteMessage {
	type: 'calliope.write';
	serviceId: string | number;
	characteristicId: string | number;
	message: string;
	encoding?: string | null;
	withResponse?: boolean | null;
}

interface SubscribeMessage {
	type: 'calliope.subscribe' | 'calliope.unsubscribe';
	serviceId: string | number;
	characteristicId: string | number;
}

type IncomingMessage = ReadMessage | WriteMessage | SubscribeMessage;

// ---- Helpers --------------------------------------------------------------

function base64ToUint8Array(b64: string): Uint8Array {
	if (!b64) return new Uint8Array(0);
	const raw = atob(b64);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

function uint8ArrayToBase64(arr: Uint8Array): string {
	let s = '';
	for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
	return btoa(s);
}

/**
 * The ML data program's channel (0x02xx) a characteristic id names, or null.
 * Only Blocks-style ids (`0b50XXXX-…` or a raw number) count: a foreign UUID
 * (micro:bit, Nordic UART) never maps onto the program's channels.
 */
function mlChannelOf(id: number | string): number | null {
	if (typeof id !== 'number' && !/^0b50/i.test(String(id))) return null;
	const channel = characteristicToChannel(id);
	return isMlChannel(channel) ? channel : null;
}

function normalizeUuid(id: number | string): BluetoothServiceUUID {
	if (typeof id === 'number') return id;
	return String(id).toLowerCase() as BluetoothServiceUUID;
}

// Consolidated 5-char channel names, for labelling BLE traffic in the comms
// panel (the USB path is labelled by the widget's own codec). 0x0110 carries
// pin/action/data events demuxed by data[19]; 0x0120 packs P0..P2.
const BLE_CH_NAME: Record<number, string> = {
	0x0100: 'COMMAND',
	0x0101: 'STATE',
	0x0102: 'MOTION',
	0x0110: 'SENSOR_EVENT',
	0x0120: 'ANALOG_IN'
};

// Blocks GATT service + COMMAND characteristic UUIDs, and the RESET command byte
// ((CMD_CONFIG << 5) | RESET = 0x03). sendReset() writes this to COMMAND on a
// program switch so the device clears the previous program's touch/pin/actuator
// state — the BLE/USB link stays connected across the switch, so the device gets
// no connect/disconnect of its own to reset on.
const MM_SERVICE_UUID = '0b50f3e4-607f-4151-9091-7d008d6ffc5c';
const MM_COMMAND_CHAR_UUID = '0b500100-607f-4151-9091-7d008d6ffc5c';
const RESET_COMMAND_BYTE = 0x03;

/**
 * Max age (ms) of a cached STATE/MOTION broadcast value before doRead stops
 * serving it from cache and does a fresh per-read round-trip instead. The
 * device broadcasts each channel roughly every ~50ms, so 250ms tolerates a few
 * dropped frames while still catching a stalled/rebooted broadcaster or a cache
 * gone stale while this editor was backgrounded (the editor-switch case).
 */
const USB_CACHE_FRESH_MS = 250;

/**
 * Backoff for the post-flash re-arm sweep of NATIVE (iOS/Android proxy)
 * subscriptions. The mini reboots into the freshly-flashed program, so the
 * host needs a few seconds to reconnect and rediscover services — the early
 * attempts are expected to fail. We keep trying until every desired
 * subscription is active again, then stop.
 */
const NATIVE_FLASH_REARM_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000];

/**
 * How long a read of an ML data program channel waits for its next frame when
 * nothing is cached: ML_INFO comes once a second, MOTION every 20 ms.
 */
const ML_READ_WAIT_MS = 1_500;
/** How old a cached ML_INFO may be to answer a read (it is announced every second). */
const ML_INFO_FRESH_MS = 2_500;

// ---- Host class -----------------------------------------------------------

export type CalliopeRemoteHostOptions =
	| {
			/** The iframe element to send postMessages back to. */
			iframe: () => HTMLIFrameElement | null;
			/**
			 * Target origin for postMessage. Defaults to the current document's
			 * origin — the iframe is normally same-origin (it lives at
			 * /blocks/index.html under the campus domain). Pass an explicit origin
			 * when the editor is served from a separate origin (e.g. a vendor CDN).
			 * Wildcard ('*') is never used.
			 */
			origin?: string;
	  }
	| {
			/**
			 * Delivers a message to the editor (already carrying
			 * `source: 'calliope-host'`): for an editor in the same page, a
			 * postMessage to the page's own window.
			 */
			post: (message: Record<string, unknown>) => void;
	  };

export class CalliopeRemoteHost {
	private iframeAccess: (() => HTMLIFrameElement | null) | null = null;
	private origin = '';
	private post: ((message: Record<string, unknown>) => void) | null = null;

	// BLE state
	private bleServer: BluetoothRemoteGATTServer | null = null;
	private bleChars = new Map<string, BluetoothRemoteGATTCharacteristic>();
	private bleNotifyListeners = new Map<string, (ev: Event) => void>();

	// Durable notification intent for the WEB transports (BLE + USB-serial). The
	// iframe subscribes ONCE at load — usually BEFORE any device is connected,
	// and it never re-subscribes after a reconnect (it believes it stays
	// connected forever, see calliopeRemote.js). Without a durable record, a
	// subscribe issued while disconnected — or any subscription after a
	// post-flash / out-of-range reconnect — is silently dropped and the editor
	// never receives button/touch/gesture/pin/data events again. This mirrors
	// `nativeDesired`; the calliopeState watcher re-arms these on every
	// (re)connect of whichever web transport comes up. Keyed by charKey.
	private webDesired = new Map<
		string,
		{ serviceId: string | number; characteristicId: string | number }
	>();
	/** Last-seen web-BLE / USB connected state, so we only act on transitions. */
	private bleConnForSubs = false;
	private usbConnForSubs = false;
	// Last-seen lastFlashAt, to detect a completed flash. A USB flash keeps
	// usbStatus frozen at 'connected' (no connect edge), so the usbConnForSubs
	// trigger never fires post-flash — the firmware rebooted and forgot its
	// NOTIFY subscriptions, leaving live comms dead until a manual reconnect.
	// Re-arm on the flash edge instead.
	private lastFlashAtForSubs = 0;

	// Native-proxy state. When the widget is hosted inside iOS/Android, GATT
	// calls go through the bridge instead of Web Bluetooth — same UUIDs, same
	// semantics, just a different transport. One unsub per (service, char).
	private nativeSubs = new Map<string, () => void>();
	// What the iframe asked to have notifications for, keyed by charKey. This
	// is the durable *intent* — it outlives BLE drops so we can re-arm the
	// native subscription after the host's auto-reconnect. `nativeSubs` holds
	// only the *currently active* unsubs (a subset of nativeDesired's keys).
	private nativeDesired = new Map<
		string,
		{ serviceId: string | number; characteristicId: string | number }
	>();
	/** Pending timers of the post-flash native re-arm sweep. See the flash edge below. */
	private nativeFlashRearmTimers: ReturnType<typeof setTimeout>[] = [];
	/** Unsub for the calliopeState watcher that re-arms/tears down native subs across (re)connects. */
	private stateUnsub: (() => void) | null = null;
	/** Last-seen native-connected state, so we only act on transitions. */
	private nativeConnected = false;
	/** Set once dispose() runs, so an op suspended at an await can't resurrect freed state. */
	private disposed = false;

	// USB state
	private usbUnsub: (() => void) | null = null;
	/** Channels (16-bit Blocks ids) the iframe asked us to forward as notifications. */
	private usbNotifySubscribed = new Set<number>();
	/** Last value seen per USB channel — answers reads when serial is broadcast-only. */
	private usbLastByChannel = new Map<number, Uint8Array>();
	/**
	 * Receive time (ms, performance/Date) per USB channel for usbLastByChannel.
	 * The STATE/MOTION fast path serves the cache only while it is FRESH; a stale
	 * entry (reboot, broadcaster stall, or an editor-switch where this iframe was
	 * backgrounded) falls through to a round-trip instead of being served frozen.
	 */
	private usbLastTsByChannel = new Map<number, number>();
	/**
	 * Pending USB reads keyed by channel. Each entry is resolved when the
	 * matching `RES_READ` frame arrives in `ensureUsbBound`'s listener, or
	 * when the per-read timeout in `doRead` fires (whichever comes first).
	 * Only one read can be in flight per channel — the firmware doesn't
	 * carry a request id, so we can't disambiguate parallel reads.
	 */
	private usbReadWaiters = new Map<number, (data: Uint8Array) => void>();
	/**
	 * Map from Blocks channel → original full UUID the iframe used.
	 * USB frames carry only 16-bit channels, but we want to emit notifies
	 * using the same characteristicId the iframe subscribed with so
	 * the iframe's lookup matches.
	 */
	private channelToCharUuid = new Map<
		number,
		{ serviceId: string | number; characteristicId: string | number }
	>();

	/** Single Promise chain so GATT operations never overlap on the same device. */
	private opQueue: Promise<void> = Promise.resolve();

	constructor(opts: CalliopeRemoteHostOptions) {
		if ('post' in opts) {
			this.post = opts.post;
		} else {
			this.iframeAccess = opts.iframe;
			const fallbackOrigin = typeof window !== 'undefined' ? window.location.origin : '';
			this.origin = opts.origin ?? fallbackOrigin;
		}

		// In native mode the host owns the radio and auto-reconnects after a BLE
		// drop (mini reboot, post-flash reset, brief out-of-range). The iframe
		// subscribes once and assumes it stays subscribed forever, so we tear
		// down active native subscriptions when the link drops and re-arm them
		// from `nativeDesired` once it's back — otherwise notifications go silent
		// for the rest of the session. Everything is funnelled through opQueue so
		// it stays serialized with the per-message handlers.
		this.stateUnsub = calliopeState.subscribe((s) => {
			// Native: tear down on drop, re-arm from nativeDesired once back.
			const nativeConnected = isNativeMode() && s.bleStatus === 'connected';
			if (nativeConnected !== this.nativeConnected) {
				this.nativeConnected = nativeConnected;
				if (nativeConnected && this.nativeDesired.size > 0)
					this.enqueue(() => this.resyncNativeSubs());
				else if (!nativeConnected && this.nativeSubs.size > 0)
					this.enqueue(() => this.teardownActiveNativeSubs());
			}
			// Web BLE: same problem (iframe subscribes once, never re-subscribes).
			// Re-arm webDesired on every (re)connect; tear active listeners down on
			// drop so a fresh GATT char is bound on reconnect.
			const bleConnected = !isNativeMode() && s.bleStatus === 'connected';
			if (bleConnected !== this.bleConnForSubs) {
				this.bleConnForSubs = bleConnected;
				if (bleConnected && this.webDesired.size > 0) this.enqueue(() => this.resyncWebSubs('ble'));
				else if (!bleConnected) {
					if (this.bleNotifyListeners.size > 0) this.enqueue(() => this.teardownActiveBleSubs());
					// BLE dropped while USB is still up → comms fall back to USB. Re-arm
					// the desired subscriptions over USB so the firmware broadcaster keeps
					// streaming (matches currentTransport()'s USB fallback).
					if (s.usbStatus === 'connected' && this.webDesired.size > 0)
						this.enqueue(() => this.resyncWebSubs('usb'));
				}
			}
			// Web USB (Blocks serial): re-send NOTIFY_START for desired subs once the
			// serial transport connects (the firmware's broadcaster needs re-arming).
			const usbConnected = !isNativeMode() && s.usbStatus === 'connected';
			if (usbConnected !== this.usbConnForSubs) {
				this.usbConnForSubs = usbConnected;
				if (usbConnected && this.webDesired.size > 0) this.enqueue(() => this.resyncWebSubs('usb'));
			}
			// Flash edge: a completed flash rebooted the firmware (which forgot its
			// NOTIFY subscriptions) WITHOUT a usbStatus edge, so the trigger above
			// misses it. Re-arm desired subs + drop the STATE/MOTION read cache so
			// the next reads round-trip to the freshly booted device instead of
			// serving stale cached values — restores live comms after "übertragen".
			if (s.lastFlashAt && s.lastFlashAt !== this.lastFlashAtForSubs) {
				this.lastFlashAtForSubs = s.lastFlashAt;
				this.usbLastTsByChannel.clear();
				if (usbConnected && this.webDesired.size > 0) {
					this.enqueue(() => this.resyncWebSubs('usb'));
				}
				// Native (iOS/Android proxy): the same reboot-forgot-its-subscriptions
				// problem, and worse — the host deliberately HIDES the flash reboot
				// from us (it debounces the disconnect so the campus dot doesn't
				// flicker red→green), so `bleStatus` never leaves 'connected' and the
				// nativeConnected watcher above gets no edge to re-arm on. Meanwhile
				// the reboot cleared every CCCD on the device. The result was an editor
				// whose writes still worked while nothing came back: STATE/MOTION
				// survived (the VM falls back to polling reads) but every hardware
				// EVENT — button, touch, pin, data — rides the SENSOR_EVENT notify
				// characteristic only, so the hats went permanently silent.
				if (isNativeMode() && this.nativeDesired.size > 0) {
					this.scheduleNativeFlashRearm();
				}
			}
		});
	}

	/** Dispatch a message from the iframe. Returns true if we handled it. */
	handleMessage(data: unknown): boolean {
		if (!data || typeof data !== 'object') return false;
		const msg = data as IncomingMessage;
		switch (msg.type) {
			case 'calliope.read':
				// An ML data program read only waits for the next frame, so it stays
				// out of the queue, which it would hold up to ML_READ_WAIT_MS.
				if (!isNativeMode() && mlChannelOf(msg.characteristicId) !== null) void this.readMl(msg);
				else this.enqueue(() => this.doRead(msg));
				return true;
			case 'calliope.write':
				this.enqueue(() => this.doWrite(msg));
				return true;
			case 'calliope.subscribe':
				this.enqueue(() => this.doSubscribe(msg));
				return true;
			case 'calliope.unsubscribe':
				this.enqueue(() => this.doUnsubscribe(msg));
				return true;
			default:
				return false;
		}
	}

	/**
	 * Tell the device to soft-reset its blocks session (disarm touch, stop
	 * outputs, show the name pattern). Campus calls this on a program/editor
	 * switch — the BLE/USB link stays up across the switch, so the device gets no
	 * connect/disconnect of its own to reset on. Routed through the same write
	 * queue + transport (BLE GATT / USB Blocks-frame) as the iframe's own writes.
	 */
	sendReset(): void {
		this.enqueue(() =>
			this.doWrite({
				type: 'calliope.write',
				serviceId: MM_SERVICE_UUID,
				characteristicId: MM_COMMAND_CHAR_UUID,
				message: btoa(String.fromCharCode(RESET_COMMAND_BYTE)),
				encoding: 'base64',
				withResponse: false
			})
		);
	}

	/** Drop all state. Called when the iframe is unmounted. */
	dispose(): void {
		this.disposed = true;
		this.clearNativeFlashRearm();
		for (const [key, listener] of this.bleNotifyListeners) {
			const char = this.bleChars.get(key);
			try {
				char?.removeEventListener('characteristicvaluechanged', listener);
			} catch {
				/* ignore */
			}
		}
		this.bleNotifyListeners.clear();
		this.bleChars.clear();
		this.bleServer = null;
		this.webDesired.clear();
		if (this.usbUnsub) {
			try {
				this.usbUnsub();
			} catch {
				/* ignore */
			}
			this.usbUnsub = null;
		}
		this.usbNotifySubscribed.clear();
		this.usbLastByChannel.clear();
		this.usbLastTsByChannel.clear();
		this.channelToCharUuid.clear();
		for (const resolve of this.usbReadWaiters.values()) {
			try {
				resolve(new Uint8Array(0));
			} catch {
				/* ignore */
			}
		}
		this.usbReadWaiters.clear();
		for (const unsub of this.nativeSubs.values()) {
			try {
				unsub();
			} catch {
				/* ignore */
			}
		}
		this.nativeSubs.clear();
		this.nativeDesired.clear();
		if (this.stateUnsub) {
			try {
				this.stateUnsub();
			} catch {
				/* ignore */
			}
			this.stateUnsub = null;
		}
	}

	// ---- Internal -----------------------------------------------------------

	private enqueue(fn: () => Promise<void>): void {
		this.opQueue = this.opQueue.then(fn).catch((err) => {
			logBridge('error', `host op threw (silenced): ${(err as Error)?.message ?? err}`, {
				level: 'error'
			});
		});
	}

	private postToIframe(payload: Record<string, unknown>): void {
		if (this.post) {
			try {
				this.post({ source: 'calliope-host', ...payload });
			} catch (err) {
				logBridge('iframe-out', `post failed: ${(err as Error)?.message ?? err}`, { level: 'warn' });
			}
			return;
		}
		const iframe = this.iframeAccess?.();
		if (!iframe?.contentWindow) return;
		if (!this.origin || this.origin === '*') {
			// Refuse to broadcast device I/O messages with a wildcard target —
			// any cross-origin parent could read them. The constructor sets a
			// sensible default; if it's empty we're probably running in a test
			// env where the call should be a no-op.
			logBridge(
				'iframe-out',
				'CalliopeRemoteHost.postToIframe: no concrete origin configured; dropping message',
				{ level: 'warn' }
			);
			return;
		}
		iframe.contentWindow.postMessage({ source: 'calliope-host', ...payload }, this.origin);
	}

	private currentTransport(): 'usb' | 'ble' | 'native' | null {
		const s = getState();
		if (isNativeMode()) {
			// In native mode the host owns the radio; BLE is the only transport
			// the campus speaks. Treat any BLE-connected status as native-ready.
			return s.bleStatus === 'connected' ? 'native' : null;
		}
		// Prefer BLE over USB for Blocks comms: BLE GATT reads return the cached
		// STATE/MOTION value instantly, whereas each USB read is a serial frame
		// round-trip — so with both connected the ~50ms poll feels sluggish on USB.
		if (s.bleStatus === 'connected') return 'ble';
		// USB live Blocks comms (the iframe's reads / writes / subscribes — pin
		// arming, command sending, and the STATE/MOTION/event stream). BLE is
		// preferred above when both are connected (cached GATT reads beat a serial
		// round-trip), but USB is a full, supported comms transport for everyone —
		// the fast CMSIS-DAP mailbox path (blocks-dap) makes it reliable. Hex
		// RECOGNITION (getRunningProgramType) and FLASHING (flashCalliope) use their
		// own serial paths, not this bridge.
		if (s.usbStatus === 'connected') return 'usb';
		return null;
	}

	/** Stable map key for a (service, characteristic) pair, normalized like the bridge. */
	private charKey(serviceId: string | number, characteristicId: string | number): string {
		return `${normalizeUuid(serviceId)}|${normalizeUuid(characteristicId)}`;
	}

	// ---- BLE helpers --------------------------------------------------------

	private async getBleChar(
		serviceId: string | number,
		characteristicId: string | number
	): Promise<BluetoothRemoteGATTCharacteristic | null> {
		const sUuid = normalizeUuid(serviceId);
		const cUuid = normalizeUuid(characteristicId);
		const key = `${sUuid}|${cUuid}`;
		const cached = this.bleChars.get(key);
		if (cached && this.bleServer?.connected) return cached;

		const device = await getConnectedBleDevice();
		if (!device?.gatt) return null;

		if (!this.bleServer?.connected) {
			try {
				this.bleServer = await device.gatt.connect();
				this.bleChars.clear();
			} catch (err) {
				logBridge('ble', `gatt.connect failed (silenced): ${(err as Error)?.message ?? err}`, {
					level: 'warn'
				});
				this.bleServer = null;
				return null;
			}
		}

		// Retry service/characteristic resolution against a short deadline. On slower
		// (Windows) BT stacks, Web Bluetooth service discovery can still be running
		// right after gatt.connect() resolves, so getPrimaryService throws
		// NotFoundError for the first ~250ms. Resolving once (as before) turned that
		// transient race into a permanent null: the notify subscriptions armed once
		// on the connect edge (armBleSub) then never attached, so live comms stayed
		// dead until a manual reconnect — the "connected but no Blocks comms" bug.
		// Retrying lets it self-heal, and both armBleSub and doRead inherit the
		// resilience through this shared chokepoint.
		const RESOLVE_TIMEOUT_MS = 1500;
		const RESOLVE_RETRY_MS = 150;
		const deadline = Date.now() + RESOLVE_TIMEOUT_MS;
		for (;;) {
			if (!this.bleServer?.connected) return null; // link dropped mid-resolve
			try {
				const service = await this.bleServer.getPrimaryService(sUuid);
				const char = await service.getCharacteristic(cUuid);
				this.bleChars.set(key, char);
				return char;
			} catch (err) {
				if (Date.now() + RESOLVE_RETRY_MS >= deadline) {
					logBridge(
						'ble',
						`getCharacteristic ${sUuid}/${cUuid} failed after retries (silenced): ${(err as Error)?.message ?? err}`,
						{ level: 'warn' }
					);
					return null;
				}
				await new Promise((r) => setTimeout(r, RESOLVE_RETRY_MS));
			}
		}
	}

	// ---- USB helpers --------------------------------------------------------

	private ensureUsbBound(): void {
		if (this.usbUnsub) return;
		logBridge('usb', 'binding to Blocks frame stream', { level: 'info' });
		const onFrame = (frame: BlocksFrame) => {
			const ml = isMlChannel(frame.channel);
			this.usbLastByChannel.set(frame.channel, frame.data);
			this.usbLastTsByChannel.set(frame.channel, Date.now());
			// RES_READ frame closes out the pending read for this channel. The
			// resolver is removed first so a late-arriving NOTIFY for the same
			// channel doesn't double-resolve. The ML data program is never asked,
			// so any frame of its answers a read of its channel.
			if (frame.type === BLOCKS_RES.READ || ml) {
				const waiter = this.usbReadWaiters.get(frame.channel);
				if (waiter) {
					this.usbReadWaiters.delete(frame.channel);
					try {
						waiter(frame.data);
					} catch {
						/* ignore */
					}
				}
			}
			const mapped = this.channelToCharUuid.get(frame.channel);
			const isPushedNotify = frame.type === BLOCKS_RES.NOTIFY;
			const isSubscribed = this.usbNotifySubscribed.has(frame.channel);
			if (!mapped) return;
			// The ML data program streams from boot: relay only what was subscribed.
			if (ml ? !isSubscribed || !isPushedNotify : !isPushedNotify && !isSubscribed) return;
			this.postToIframe({
				type: 'calliope.notify',
				serviceId: mapped.serviceId,
				characteristicId: mapped.characteristicId,
				message: uint8ArrayToBase64(frame.data),
				encoding: 'base64'
			});
		};
		const unsubDap = onBlocksDapFrame(onFrame);
		const unsubMl = onMlDataFrame(onFrame);
		this.usbUnsub = () => {
			unsubDap();
			unsubMl();
		};
	}

	// ---- ML data program (USB serial, channels 0x02xx) ------------------------

	/** Subscribe to an ML data program channel: bookkeeping only, it streams anyway. */
	private armMlSub(serviceId: string | number, characteristicId: string | number): void {
		this.ensureUsbBound();
		const channel = mlChannelOf(characteristicId);
		if (channel === null) return;
		this.usbNotifySubscribed.add(channel);
		this.channelToCharUuid.set(channel, { serviceId, characteristicId });
	}

	/**
	 * Read an ML data program channel: its latest frame (ML_INFO while it is
	 * fresh, MOTION while it is), else the next one to arrive. Nothing is sent:
	 * the program does not listen (the mini 2's DAL serial receive goes deaf).
	 */
	private async readMl(msg: ReadMessage): Promise<void> {
		this.ensureUsbBound();
		const channel = mlChannelOf(msg.characteristicId) ?? 0;
		this.channelToCharUuid.set(channel, {
			serviceId: msg.serviceId,
			characteristicId: msg.characteristicId
		});
		const age = Date.now() - (this.usbLastTsByChannel.get(channel) ?? 0);
		const freshMs = channel === 0x0200 ? ML_INFO_FRESH_MS : USB_CACHE_FRESH_MS;
		let data = this.usbLastByChannel.get(channel);
		if (!data || age >= freshMs) {
			const stale = this.usbReadWaiters.get(channel);
			if (stale) {
				this.usbReadWaiters.delete(channel);
				stale(new Uint8Array(0));
			}
			data = await new Promise<Uint8Array>((resolve) => {
				this.usbReadWaiters.set(channel, resolve);
				setTimeout(() => {
					if (this.usbReadWaiters.get(channel) === resolve) {
						this.usbReadWaiters.delete(channel);
						resolve(new Uint8Array(0));
					}
				}, ML_READ_WAIT_MS);
			});
		}
		this.postToIframe({
			type: 'calliope.readResult',
			reqId: msg.reqId,
			message: uint8ArrayToBase64(data),
			encoding: 'base64'
		});
	}

	// ---- Per-message handlers ----------------------------------------------

	// Mirror a BLE GATT op into the widget comms panel (the widget only taps the
	// USB frame stream itself, so BLE traffic was invisible there). Same labels +
	// live-flagging as the USB path: reads → Live tab, writes/notifies → Stream.
	private logBleProxy(
		direction: 'tx' | 'rx',
		op: string,
		characteristicId: string | number,
		data: Uint8Array
	): void {
		const channel = characteristicToChannel(characteristicId);
		const chHex = `0x${channel.toString(16).padStart(4, '0')}`;
		const name = BLE_CH_NAME[channel] ?? chHex;
		const isLive =
			op === 'READ' &&
			(channel === 0x0100 || channel === 0x0101 || channel === 0x0102 || channel === 0x0120);
		const max = 32;
		let bytes = '';
		for (let i = 0; i < Math.min(data.length, max); i++) {
			bytes += (i ? ' ' : '') + data[i].toString(16).padStart(2, '0').toUpperCase();
		}
		if (data.length > max) bytes += ` …(+${data.length - max})`;
		pushProxy({
			direction,
			transport: 'ble',
			kind: 'blocks',
			live: isLive,
			liveKey: isLive ? name : undefined,
			text: `${op} ch=${chHex} (${name})${data.length > 0 ? ` bytes=${bytes}` : ''}`
		});
	}

	private async doRead(msg: ReadMessage): Promise<void> {
		const t = this.currentTransport();
		if (t === 'native') {
			try {
				const data = await nativeGattRead(msg.serviceId, msg.characteristicId);
				this.postToIframe({
					type: 'calliope.readResult',
					reqId: msg.reqId,
					message: uint8ArrayToBase64(data),
					encoding: 'base64'
				});
			} catch (err) {
				logBridge('native', `read failed (silenced): ${(err as Error)?.message ?? err}`, {
					level: 'warn'
				});
				this.postToIframe({
					type: 'calliope.readResult',
					reqId: msg.reqId,
					message: '',
					encoding: 'base64'
				});
			}
			return;
		}
		if (t === 'usb') {
			this.ensureUsbBound();
			const channel = characteristicToChannel(msg.characteristicId);
			this.channelToCharUuid.set(channel, {
				serviceId: msg.serviceId,
				characteristicId: msg.characteristicId
			});
			// FAST PATH: STATE/MOTION are pushed continuously by the device's serial
			// broadcaster (~50ms) and cached here, so serve them straight from cache —
			// no per-read serial round-trip — but ONLY while the cache is FRESH. A
			// stale entry (device rebooted, broadcaster stalled, or this editor was
			// backgrounded and just became active again on an editor-switch) would
			// otherwise be served as a frozen value forever, which read as "STATE not
			// updating" / "nothing reads after switching editors". When stale we fall
			// through to the round-trip below, which the firmware always answers and
			// which re-primes the cache. COMMAND (handshake) and ANALOG (on-demand
			// round-robin) aren't broadcast, so they always round-trip.
			const cachedTs = this.usbLastTsByChannel.get(channel) ?? 0;
			const cacheFresh = Date.now() - cachedTs < USB_CACHE_FRESH_MS;
			if (
				(channel === 0x0101 || channel === 0x0102) &&
				this.usbLastByChannel.has(channel) &&
				cacheFresh
			) {
				this.postToIframe({
					type: 'calliope.readResult',
					reqId: msg.reqId,
					message: uint8ArrayToBase64(this.usbLastByChannel.get(channel) ?? new Uint8Array(0)),
					encoding: 'base64'
				});
				return;
			}
			// Register the waiter BEFORE sending so we never miss a fast reply.
			// If a previous read on the same channel is still pending, drop it
			// (resolve with empty) — the firmware only ever has one reply
			// outstanding per channel anyway.
			const stale = this.usbReadWaiters.get(channel);
			if (stale) {
				this.usbReadWaiters.delete(channel);
				try {
					stale(new Uint8Array(0));
				} catch {
					/* ignore */
				}
			}
			const data = await new Promise<Uint8Array>((resolve) => {
				this.usbReadWaiters.set(channel, resolve);
				const timer = setTimeout(() => {
					if (this.usbReadWaiters.get(channel) === resolve) {
						this.usbReadWaiters.delete(channel);
						resolve(this.usbLastByChannel.get(channel) ?? new Uint8Array(0));
					}
				}, 800);
				void (async () => {
					try {
						await sendBlocksDapFrame(buildBlocksFrame(BLOCKS_REQ.READ, channel));
					} catch (err) {
						logBridge('usb', `read req failed (silenced): ${(err as Error)?.message ?? err}`, {
							level: 'warn'
						});
						clearTimeout(timer);
						if (this.usbReadWaiters.get(channel) === resolve) {
							this.usbReadWaiters.delete(channel);
							resolve(new Uint8Array(0));
						}
					}
				})();
			});
			this.postToIframe({
				type: 'calliope.readResult',
				reqId: msg.reqId,
				message: uint8ArrayToBase64(data),
				encoding: 'base64'
			});
			return;
		}
		if (t === 'ble') {
			const char = await this.getBleChar(msg.serviceId, msg.characteristicId);
			if (char) {
				try {
					const view = await char.readValue();
					const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
					this.logBleProxy('rx', 'READ', msg.characteristicId, bytes);
					this.postToIframe({
						type: 'calliope.readResult',
						reqId: msg.reqId,
						message: uint8ArrayToBase64(bytes),
						encoding: 'base64'
					});
					return;
				} catch (err) {
					logBridge('ble', `read failed (silenced): ${(err as Error)?.message ?? err}`, {
						level: 'warn'
					});
				}
			}
		}
		// Fallback: empty result.
		this.postToIframe({
			type: 'calliope.readResult',
			reqId: msg.reqId,
			message: '',
			encoding: 'base64'
		});
	}

	private async doWrite(msg: WriteMessage): Promise<void> {
		const data =
			msg.encoding === 'base64'
				? base64ToUint8Array(msg.message || '')
				: new TextEncoder().encode(msg.message || '');
		// The ML data program takes no input.
		if (!isNativeMode() && mlChannelOf(msg.characteristicId) !== null) return;
		const t = this.currentTransport();
		if (t === 'native') {
			try {
				await nativeGattWrite(msg.serviceId, msg.characteristicId, data, !!msg.withResponse);
			} catch (err) {
				logBridge('native', `write failed (silenced): ${(err as Error)?.message ?? err}`, {
					level: 'warn'
				});
			}
			return;
		}
		if (t === 'usb') {
			// USB live comms ride the CMSIS-DAP RAM mailbox (codal/mini-3), not the
			// UART — see lib/mini-connection-widget/blocks-dap.ts. sendBlocksDapFrame
			// enqueues into the DAP loop's FIFO and returns immediately, so doWrite
			// never blocks the opQueue (the jam that stalled the old serial path), and
			// delivery is reliable at the USB/SWD layer (no UART loss). WRITE_RESPONSE
			// still asks the device to ack, but we don't await it here.
			const channel = characteristicToChannel(msg.characteristicId);
			const reqType = msg.withResponse ? BLOCKS_REQ.WRITE_RESPONSE : BLOCKS_REQ.WRITE;
			try {
				await sendBlocksDapFrame(buildBlocksFrame(reqType, channel, data));
			} catch (err) {
				logBridge('usb', `write failed (silenced): ${(err as Error)?.message ?? err}`, {
					level: 'warn'
				});
			}
			return;
		}
		if (t === 'ble') {
			const char = await this.getBleChar(msg.serviceId, msg.characteristicId);
			if (!char) return;
			const buf = data.buffer.slice(
				data.byteOffset,
				data.byteOffset + data.byteLength
			) as ArrayBuffer;
			try {
				if (msg.withResponse) {
					await char.writeValueWithResponse(buf);
				} else if ('writeValueWithoutResponse' in char) {
					await (
						char as unknown as { writeValueWithoutResponse: (b: BufferSource) => Promise<void> }
					).writeValueWithoutResponse(buf);
				} else {
					await (char as unknown as { writeValue: (b: BufferSource) => Promise<void> }).writeValue(
						buf
					);
				}
				this.logBleProxy('tx', 'WRITE', msg.characteristicId, data);
			} catch (err) {
				logBridge('ble', `write failed (silenced): ${(err as Error)?.message ?? err}`, {
					level: 'warn'
				});
			}
		}
	}

	private async doSubscribe(msg: SubscribeMessage): Promise<void> {
		if (isNativeMode()) {
			// Record the durable intent first — even if BLE isn't connected yet —
			// then arm it if we can. `ensureNativeSub` no-ops when disconnected or
			// already active; the calliopeState watcher arms it once connected.
			const key = this.charKey(msg.serviceId, msg.characteristicId);
			this.nativeDesired.set(key, {
				serviceId: msg.serviceId,
				characteristicId: msg.characteristicId
			});
			await this.ensureNativeSub(key);
			return;
		}
		// Record durable intent BEFORE arming, so a subscribe issued while
		// disconnected (the iframe subscribes once at load, before connect) — or
		// across any reconnect — is re-armed by the calliopeState watcher.
		const key = this.charKey(msg.serviceId, msg.characteristicId);
		this.webDesired.set(key, { serviceId: msg.serviceId, characteristicId: msg.characteristicId });
		// The ML data program's channels exist over USB only, on whichever USB
		// link carries it (DAPLink or the mini 2's J-Link), whatever else is up.
		if (mlChannelOf(msg.characteristicId) !== null) {
			this.armMlSub(msg.serviceId, msg.characteristicId);
			return;
		}
		const t = this.currentTransport();
		if (t === 'usb') {
			await this.armUsbSub(msg.serviceId, msg.characteristicId);
		} else {
			// BLE now, or not-yet-connected: arm if a device is present; otherwise
			// the watcher re-arms from webDesired once BLE connects.
			await this.armBleSub(msg.serviceId, msg.characteristicId);
		}
	}

	/** Arm a USB (Blocks-serial) notification subscription. Idempotent-ish. */
	private async armUsbSub(
		serviceId: string | number,
		characteristicId: string | number
	): Promise<void> {
		this.ensureUsbBound();
		const channel = characteristicToChannel(characteristicId);
		this.usbNotifySubscribed.add(channel);
		this.channelToCharUuid.set(channel, { serviceId, characteristicId });
		try {
			await sendBlocksDapFrame(buildBlocksFrame(BLOCKS_REQ.NOTIFY_START, channel));
		} catch (err) {
			logBridge('usb', `subscribe failed (silenced): ${(err as Error)?.message ?? err}`, {
				level: 'warn'
			});
		}
	}

	/**
	 * Arm a web-BLE notification subscription on the currently-connected device.
	 * No-op when already armed or when no device is connected (the watcher
	 * re-arms from webDesired once BLE connects). Binds a fresh GATT char each
	 * time via getBleChar, so it's safe to call after a reconnect.
	 */
	private async armBleSub(
		serviceId: string | number,
		characteristicId: string | number
	): Promise<void> {
		const key = this.charKey(serviceId, characteristicId);
		if (this.bleNotifyListeners.has(key)) return;
		const char = await this.getBleChar(serviceId, characteristicId);
		if (!char) return; // no device yet — stays in webDesired, re-armed on connect
		const listener = (ev: Event) => {
			const target = ev.target as BluetoothRemoteGATTCharacteristic;
			const value = target.value;
			if (!value) return;
			const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
			this.logBleProxy('rx', 'NOTIFY', characteristicId, bytes);
			this.postToIframe({
				type: 'calliope.notify',
				serviceId,
				characteristicId,
				message: uint8ArrayToBase64(bytes),
				encoding: 'base64'
			});
		};
		char.addEventListener('characteristicvaluechanged', listener);
		this.bleNotifyListeners.set(key, listener);
		try {
			await char.startNotifications();
		} catch (err) {
			logBridge('ble', `startNotifications failed (silenced): ${(err as Error)?.message ?? err}`, {
				level: 'warn'
			});
			char.removeEventListener('characteristicvaluechanged', listener);
			this.bleNotifyListeners.delete(key);
		}
	}

	/** Re-arm every desired web subscription on the given transport after a (re)connect. */
	private async resyncWebSubs(transport: 'ble' | 'usb'): Promise<void> {
		for (const { serviceId, characteristicId } of this.webDesired.values()) {
			if (mlChannelOf(characteristicId) !== null) this.armMlSub(serviceId, characteristicId);
			else if (transport === 'usb') await this.armUsbSub(serviceId, characteristicId);
			else await this.armBleSub(serviceId, characteristicId);
		}
	}

	/** Drop active BLE notify listeners + stale GATT objects so a reconnect rebinds fresh. */
	private async teardownActiveBleSubs(): Promise<void> {
		for (const [key, listener] of this.bleNotifyListeners) {
			const char = this.bleChars.get(key);
			try {
				char?.removeEventListener('characteristicvaluechanged', listener);
			} catch {
				/* ignore */
			}
		}
		this.bleNotifyListeners.clear();
		this.bleChars.clear();
		this.bleServer = null;
	}

	private async doUnsubscribe(msg: SubscribeMessage): Promise<void> {
		if (isNativeMode()) {
			// Drop the intent regardless of connection state, so a reconnect won't
			// re-arm it, and tear down the active sub if one exists.
			const key = this.charKey(msg.serviceId, msg.characteristicId);
			this.nativeDesired.delete(key);
			const unsub = this.nativeSubs.get(key);
			if (unsub) {
				this.nativeSubs.delete(key);
				try {
					unsub();
				} catch {
					/* ignore */
				}
			}
			return;
		}
		// Drop durable intent so a later reconnect won't re-arm a sub the iframe dropped.
		this.webDesired.delete(this.charKey(msg.serviceId, msg.characteristicId));
		const mlChannel = mlChannelOf(msg.characteristicId);
		if (mlChannel !== null) {
			this.usbNotifySubscribed.delete(mlChannel);
			return;
		}
		const t = this.currentTransport();
		if (t === 'usb') {
			const channel = characteristicToChannel(msg.characteristicId);
			this.usbNotifySubscribed.delete(channel);
			try {
				await sendBlocksDapFrame(buildBlocksFrame(BLOCKS_REQ.NOTIFY_STOP, channel));
			} catch (err) {
				logBridge('usb', `unsubscribe failed (silenced): ${(err as Error)?.message ?? err}`, {
					level: 'warn'
				});
			}
			return;
		}
		if (t === 'ble') {
			const key = this.charKey(msg.serviceId, msg.characteristicId);
			const listener = this.bleNotifyListeners.get(key);
			const char = this.bleChars.get(key);
			if (listener && char) {
				try {
					char.removeEventListener('characteristicvaluechanged', listener);
				} catch {
					/* ignore */
				}
				try {
					await char.stopNotifications();
				} catch {
					/* ignore */
				}
			}
			this.bleNotifyListeners.delete(key);
		}
	}

	// ---- Native helpers -----------------------------------------------------

	/**
	 * Arm a native notification subscription for a desired characteristic, if
	 * we're native-connected and it isn't already active. Idempotent. All
	 * callers run it through `opQueue`, so the await never interleaves with
	 * another handler mutating `nativeSubs` / `nativeDesired`.
	 */
	private async ensureNativeSub(key: string): Promise<void> {
		if (this.nativeSubs.has(key)) return;
		if (this.currentTransport() !== 'native') return;
		const desired = this.nativeDesired.get(key);
		if (!desired) return;
		const { serviceId, characteristicId } = desired;
		try {
			const unsub = await nativeGattSubscribe(serviceId, characteristicId, (bytes) => {
				this.postToIframe({
					type: 'calliope.notify',
					serviceId,
					characteristicId,
					message: uint8ArrayToBase64(bytes),
					encoding: 'base64'
				});
			});
			// dispose() is synchronous and not queued, so it can run while we await
			// the bridge round-trip. If it did, don't repopulate the cleared map —
			// free the subscription we just created so it doesn't leak.
			if (this.disposed) {
				try {
					unsub();
				} catch {
					/* ignore */
				}
				return;
			}
			this.nativeSubs.set(key, unsub);
		} catch (err) {
			logBridge('native', `subscribe failed (silenced): ${(err as Error)?.message ?? err}`, {
				level: 'warn'
			});
		}
	}

	/** Re-arm every desired native subscription after a (re)connect. */
	private async resyncNativeSubs(): Promise<void> {
		for (const key of this.nativeDesired.keys()) {
			await this.ensureNativeSub(key);
		}
	}

	/** Drop active native subscriptions on a BLE drop, keeping the intent so a reconnect can re-arm. */
	private async teardownActiveNativeSubs(): Promise<void> {
		for (const unsub of this.nativeSubs.values()) {
			try {
				unsub();
			} catch {
				/* ignore */
			}
		}
		this.nativeSubs.clear();
	}

	/**
	 * Re-arm the native subscriptions after a flash, retrying across the mini's
	 * reboot until they're all back (or the sweep runs out).
	 *
	 * Releases the stale subscriptions properly instead of just dropping the map:
	 * each unsub also decrements the widget's per-characteristic host refcount
	 * (`native-mode.ts hostSubscribeCounts`). Dropping them would leave the count
	 * at 1, so the re-subscribe below would be taken for a *second* listener and
	 * never reach the host at all — the subscription would look armed here and be
	 * dead on the device.
	 */
	private scheduleNativeFlashRearm(): void {
		this.clearNativeFlashRearm();
		this.enqueue(() => this.teardownActiveNativeSubs());
		for (const delay of NATIVE_FLASH_REARM_DELAYS_MS) {
			this.nativeFlashRearmTimers.push(
				setTimeout(() => {
					if (this.disposed) return;
					// Done once every desired key is active again (nativeSubs' keys are
					// always a subset of nativeDesired's).
					if (this.nativeSubs.size >= this.nativeDesired.size) return;
					this.enqueue(() => this.resyncNativeSubs());
				}, delay)
			);
		}
	}

	private clearNativeFlashRearm(): void {
		for (const t of this.nativeFlashRearmTimers) clearTimeout(t);
		this.nativeFlashRearmTimers = [];
	}
}
