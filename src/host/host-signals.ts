import type { CalliopeState } from '../state';

/**
 * The connection signals Campus sends to an editor iframe whose Calliope mini
 * library is a puppet of the host: the Blocks editor's CalliopeRemote
 * (scratch-vm src/io/calliopeRemote.js) and Snap!'s Calliope library
 * (snap-calliope calliope/calliope.js). The puppet never sees the real device
 * connect, drop or reboot; these signals tell it.
 */
export type CalliopeHostSignal =
	| { type: 'calliope.setActive'; active: boolean }
	| { type: 'calliope.rehandshake' }
	| { type: 'calliope.onConnect' }
	| { type: 'calliope.rearmInputs' };

export type CalliopeHostSignalInput = {
	/** The iframe has loaded its editor and listens for messages. */
	ready: boolean;
	/** The editor is the one shown (a hidden one pauses its device access). */
	active: boolean;
};

/** How long after a flash the device has rebooted into its new program. */
export const POST_FLASH_HANDSHAKE_MS = 2_000;

type ConnectionView = Pick<
	CalliopeState,
	'bleStatus' | 'usbStatus' | 'jlinkSerialStatus' | 'jlinkUsbStatus' | 'programType' | 'lastFlashAt'
>;

/**
 * Turns the connection widget's state into the puppet's signals. Feed it every
 * state change with `update()`; it only posts on edges, so calling it more
 * often than needed is harmless.
 */
export class CalliopeHostSignals {
	private readonly post: (signal: CalliopeHostSignal) => void;

	private lastActive: boolean | null = null;
	private wasReady = false;
	private wasReadyForHandshake = false;
	private pendingConnectEvent = false;
	private prevBleConn = false;
	private prevUsbConn = false;
	private flashSeen = false;
	private lastFlashAt: number | undefined = undefined;
	private postFlashTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(post: (signal: CalliopeHostSignal) => void) {
		this.post = post;
	}

	update(s: ConnectionView, { ready, active }: CalliopeHostSignalInput): void {
		const connected = s.bleStatus === 'connected' || s.usbStatus === 'connected';

		// Tell the iframe whether it is the visible editor: a hidden one pauses
		// its device polling, a shown one resumes it. Re-sent when the iframe
		// becomes ready so a late-loading one gets the current state; the puppet
		// starts active, so a missed early signal is harmless.
		const becameReady = ready && !this.wasReady;
		this.wasReady = ready;
		if (ready && (becameReady || active !== this.lastActive)) {
			this.lastActive = active;
			this.post({ type: 'calliope.setActive', active });
		}

		// When a transport (re)connects, ask the puppet to re-handshake its
		// runtime version. It never sees the real device drop and return, so it
		// would keep its cached version and, being change-gated, never re-report
		// it after the host cleared its copy on disconnect: the program banner
		// would stay on "wird überprüft". The same COMMAND read re-arms touch
		// pads promptly. Fires on the false→true edge of (connected AND ready),
		// whether the device or the editor becomes ready first.
		const readyForHandshake = connected && ready;
		if (readyForHandshake && !this.wasReadyForHandshake) {
			this.post({ type: 'calliope.rehandshake' });
		}
		this.wasReadyForHandshake = readyForHandshake;

		// Fire the program's "when connected" hat and show the connect "C" on
		// the mini (its runtime no longer draws it itself), but only once the
		// widget has confirmed the mini runs a Blocks program and the editor can
		// receive it. A transport (re)connect is remembered per transport, so a
		// USB link added on top of Bluetooth (where `connected` stays true) still
		// counts; posting on the raw connect edge fired too early, before the
		// editor listened, and also for a mini without the Blocks program.
		const bleConn = s.bleStatus === 'connected';
		const usbConn =
			s.usbStatus === 'connected' ||
			s.jlinkSerialStatus === 'connected' ||
			s.jlinkUsbStatus === 'connected';
		if ((bleConn && !this.prevBleConn) || (usbConn && !this.prevUsbConn)) {
			this.pendingConnectEvent = true;
		}
		// Everything dropped: forget a connect that never became usable.
		if (!bleConn && !usbConn) this.pendingConnectEvent = false;
		this.prevBleConn = bleConn;
		this.prevUsbConn = usbConn;
		if (this.pendingConnectEvent && ready && s.programType === 'blocks') {
			this.pendingConnectEvent = false;
			this.post({ type: 'calliope.onConnect' });
		}

		// After a flash the device reboots into its new firmware without a
		// connection edge when USB stays "connected" throughout: re-handshake a
		// moment later so the puppet re-reads COMMAND and re-reports its version.
		// The flash time already in the state when we start is no flash of ours.
		const flashAt = s.lastFlashAt;
		if (!this.flashSeen) {
			this.flashSeen = true;
			this.lastFlashAt = flashAt;
		} else if (flashAt !== this.lastFlashAt) {
			this.lastFlashAt = flashAt;
			if (flashAt !== undefined && connected && ready) {
				if (this.postFlashTimer) clearTimeout(this.postFlashTimer);
				this.postFlashTimer = setTimeout(() => {
					this.postFlashTimer = null;
					this.post({ type: 'calliope.rehandshake' });
				}, POST_FLASH_HANDSHAKE_MS);
			}
		}
	}

	/**
	 * Ask the running program to re-arm its touch pads and pin events without
	 * a reconnect: the dev-only "Eingänge neu verbinden" action of the
	 * connection widget.
	 */
	rearmInputs(): void {
		this.post({ type: 'calliope.rearmInputs' });
	}

	dispose(): void {
		if (this.postFlashTimer) clearTimeout(this.postFlashTimer);
		this.postFlashTimer = null;
	}
}
