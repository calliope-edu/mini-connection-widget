/**
 * The Blocks editor's part of the connection banner: whether the connected
 * Calliope mini runs the Blocks runtime (the program the Blocks editor talks
 * to), and the prompts that follow from it — "this mini has no Blocks program
 * yet, transfer it", "the Blocks firmware is outdated", "inputs are being
 * prepared", the mini 2 hints (transfer over USB, then connect Bluetooth) and
 * "the mini 1 is not supported".
 *
 * Headless: it renders nothing, but feeds the widget's one banner through
 * `setBannerExtra`, offers the connection panel's "transfer program" action
 * (`setTransferProgram('blocks', …)`) and lets the banner offer a connection
 * while the editor is shown (`setConnectionUiActive`).
 *
 * Moved here from calliope-campus (src/lib/blocks/BlocksBannerSource.svelte,
 * a Svelte component there) as a plain class, so the Blocks editor on its own
 * address gets the same prompts as inside Campus. Feed it what the editor
 * reports (`setHandshake`, `setTouchPreparing`) and whether it is shown
 * (`setActive`); it follows the connection by itself.
 */
import { calliopeState, getState, type CalliopeState } from '../state';
import {
  setBannerExtra,
  setConnectionUiActive,
  setTransferProgram,
  type BannerExtra,
} from '../connection-banner-extra';
import { connectCalliope } from '../connect';
import { ensureBlocksRuntime } from '../blocks-runtime';
import { getRunningProgramType, type CalliopeProgramInfo } from '../program-type';
import { isNativeMode } from '../native-bridge';
import type { BlocksVariant } from '../blocks-runtime';

/** The banner's texts. `{error}`, `{device}` and `{expected}` are filled in. */
export interface BlocksBannerLabels {
  editorNotReady: string;
  firmwareLoadTimeout: string;
  requiresMini3Title: string;
  requiresMini3Detail: string;
  v2TransferTitle: string;
  v2TransferDetail: string;
  v2ConnectBleTitle: string;
  v2ConnectBleDetail: string;
  v2ConnectBleAction: string;
  v2ConnectBleBusy: string;
  flashAction: string;
  flashBusy: string;
  flashFailed: string;
  detectingTitle: string;
  detectingDetail: string;
  preparingTitle: string;
  preparingDetail: string;
  notBlocksTitle: string;
  notBlocksDetail: string;
  dalAmbiguousTitle: string;
  dalAmbiguousDetail: string;
  outdatedTitle: string;
  outdatedDetail: string;
  /** Shown when the editor's own connection button is clicked inside a host page. */
  connectionManagedInMainWindow: string;
}

/** As in calliope-campus messages/de.json. */
export const BLOCKS_BANNER_LABELS_DE: BlocksBannerLabels = {
  editorNotReady: 'Blocks-Editor ist nicht bereit.',
  firmwareLoadTimeout: 'Zeitüberschreitung beim Laden der Blocks-Firmware vom Editor.',
  requiresMini3Title: 'Der Blocks-Editor unterstützt diesen Calliope mini nicht.',
  requiresMini3Detail:
    'Der Blocks-Editor benötigt einen Calliope mini 2 (per Bluetooth verbunden) oder einen Calliope mini 3. Der Calliope mini 1 wird nicht unterstützt.',
  v2TransferTitle: 'Blocks-Programm übertragen',
  v2TransferDetail:
    'Über USB verbunden. Übertrage jetzt das Blocks-Programm auf den Calliope mini 2 und verbinde dich danach per Bluetooth, um es live im Editor zu nutzen.',
  v2ConnectBleTitle: 'Das Blocks-Programm ist auf dem Calliope mini 2.',
  v2ConnectBleDetail: 'Zur Kommunikation mit dem Editor wird noch eine Bluetooth-Verbindung benötigt.',
  v2ConnectBleAction: 'Verbinden',
  v2ConnectBleBusy: 'Verbinde…',
  flashAction: 'Blocks übertragen',
  flashBusy: 'Lade…',
  flashFailed: 'Übertragung fehlgeschlagen: {error}',
  detectingTitle: 'Calliope mini wird überprüft…',
  detectingDetail: 'Programm und Version werden erkannt.',
  preparingTitle: 'Eingänge werden vorbereitet…',
  preparingDetail: 'Die Berührungs- und Pin-Eingänge des Programms werden initialisiert.',
  notBlocksTitle: 'Dieser Calliope mini hat noch kein Blocks-Programm.',
  notBlocksDetail:
    'Damit der Blocks-Editor mit dem Calliope mini kommunizieren kann, muss das Blocks-Programm übertragen werden.',
  dalAmbiguousTitle: 'Du bist mit einem Calliope mini V1 oder V2 verbunden.',
  dalAmbiguousDetail:
    'Die Calliope Blocks App funktioniert nur ab dem Calliope mini V2. Übertrage zur Nutzung die angebotene Hex-Datei.',
  outdatedTitle: 'Die Blocks-Firmware auf diesem Calliope mini ist veraltet.',
  outdatedDetail:
    'Auf dem Gerät läuft v{device}, der Editor benötigt v{expected}. Bitte das Blocks-Programm neu übertragen, damit alle Funktionen wie erwartet arbeiten.',
  connectionManagedInMainWindow: 'Die Verbindung wird im Hauptfenster verwaltet.',
};

/** As in calliope-campus messages/en.json. */
export const BLOCKS_BANNER_LABELS_EN: BlocksBannerLabels = {
  editorNotReady: 'The Blocks editor is not ready.',
  firmwareLoadTimeout: 'Timed out while loading the Blocks firmware from the editor.',
  requiresMini3Title: "The Blocks editor doesn't support this Calliope mini.",
  requiresMini3Detail:
    'The Blocks editor needs a Calliope mini 2 (connected via Bluetooth) or a Calliope mini 3. The Calliope mini 1 is not supported.',
  v2TransferTitle: 'Transfer the Blocks program',
  v2TransferDetail:
    'Connected over USB. Transfer the Blocks program to the Calliope mini 2 now — afterwards connect via Bluetooth to use it live in the editor.',
  v2ConnectBleTitle: 'The Blocks program is on the Calliope mini 2.',
  v2ConnectBleDetail: 'A Bluetooth connection is still needed to communicate with the editor.',
  v2ConnectBleAction: 'Connect',
  v2ConnectBleBusy: 'Connecting…',
  flashAction: 'Flash Blocks',
  flashBusy: 'Loading…',
  flashFailed: 'Flashing failed: {error}',
  detectingTitle: 'Checking the Calliope mini…',
  detectingDetail: 'Detecting program and version.',
  preparingTitle: 'Preparing inputs…',
  preparingDetail: "The program's touch and pin inputs are being initialized.",
  notBlocksTitle: "This Calliope mini doesn't have a Blocks program yet.",
  notBlocksDetail:
    'For the Blocks editor to communicate with the Calliope mini, the Blocks program must be flashed.',
  dalAmbiguousTitle: 'You are connected to a Calliope mini V1 or V2.',
  dalAmbiguousDetail:
    'The Calliope Blocks app only works from the Calliope mini V2 on. To use it, transfer the offered hex file.',
  outdatedTitle: 'The Blocks firmware on this Calliope mini is outdated.',
  outdatedDetail:
    'The device is running v{device}, the editor requires v{expected}. Please re-flash the Blocks program so all features work as expected.',
  connectionManagedInMainWindow: 'The connection is managed in the main window.',
};

export function fillLabel(text: string, values: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (all, key: string) => values[key] ?? all);
}

export interface BlocksBannerOptions {
  /** The Blocks runtime hex the editor ships, for the variant asked. */
  loadHex: (variant: BlocksVariant) => Promise<string>;
  labels?: BlocksBannerLabels;
  /**
   * Let a Calliope mini 1 through instead of saying it is not supported
   * (Campus's debug mode, to test the DAL hex).
   */
  allowMini1?: () => boolean;
  /** Shows an error the user should see (a failed transfer). */
  onError?: (message: string) => void;
  /** Whether the Blocks editor is shown from the start (default true); see `setActive`. */
  active?: boolean;
}

type DetectState =
  | 'none'
  | 'detecting'
  | 'unsupported-board'
  | 'v2-transfer'
  | 'connect-ble'
  | 'not-blocks'
  | 'preparing-touch'
  | 'outdated';

const MAX_DETECT_PROBES = 3;
const REPROBE_DELAY_MS = 800;

/**
 * Expected runtime version, kept in lockstep with the editor's
 * static/microbit/blocks-version.json (codal), for when the editor's own
 * handshake has not arrived (over USB it often never does). Bump together with
 * blocks-version.json and the firmware's BLOCKS_RUNTIME_VERSION.
 */
const FALLBACK_EXPECTED_VERSION = 2;

export class BlocksRuntimeBanner {
  private readonly opts: BlocksBannerOptions;
  private labels: BlocksBannerLabels;

  // Inputs
  private state: CalliopeState = getState();
  private active = true;
  private deviceVersion: number | undefined;
  private expectedVersion: number | undefined;
  private outdated = false;
  private touchPreparing = false;

  // Detection
  private info: CalliopeProgramInfo | null = null;
  private probing = false;
  private confirmedBlocks = false;
  private blocksPresentKnown = false;
  private probeAttempts = 0;
  private notBlocksConcluded = false;
  private reprobeTimer: ReturnType<typeof setTimeout> | null = null;
  private probedFlashAt: number | undefined = undefined;
  private wasActive = false;
  private lastDetectInputs = '';
  private lastExtraKey = '';
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(opts: BlocksBannerOptions) {
    this.opts = opts;
    this.labels = opts.labels ?? BLOCKS_BANNER_LABELS_DE;
    this.active = opts.active ?? true;
    setTransferProgram('blocks', this.active ? { run: () => this.flashBlocks() } : null);
    setConnectionUiActive(this.active);
    this.unsubscribe = calliopeState.subscribe((s) => {
      this.state = s;
      this.update();
    });
  }

  /** Whether the Blocks editor is the one shown. */
  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    setConnectionUiActive(active);
    setTransferProgram('blocks', active ? { run: () => this.flashBlocks() } : null);
    this.update();
  }

  /** The editor's runtime-version handshake (`blocks.runtimeVersion`). */
  setHandshake(v: { runtimeVersion?: number; expectedVersion?: number; outdated?: boolean }): void {
    this.deviceVersion = v.runtimeVersion;
    this.expectedVersion = v.expectedVersion;
    this.outdated = v.outdated === true;
    this.update();
  }

  /** Forgets the editor's handshake (the mini dropped or was flashed). */
  clearHandshake(): void {
    if (this.deviceVersion === undefined && this.expectedVersion === undefined && !this.outdated) return;
    this.deviceVersion = undefined;
    this.expectedVersion = undefined;
    this.outdated = false;
    this.update();
  }

  /** The editor's `blocks.touchStatus`: inputs still being armed. */
  setTouchPreparing(preparing: boolean): void {
    if (preparing === this.touchPreparing) return;
    this.touchPreparing = preparing;
    this.update();
  }

  setLabels(labels: BlocksBannerLabels): void {
    this.labels = labels;
    this.lastExtraKey = '';
    this.update();
  }

  /** Transfers the Blocks runtime (the banner's and the panel's action). */
  async flashBlocks(): Promise<void> {
    try {
      // ensureBlocksRuntime probes the running program, then (if needed) flashes
      // the editor-owned hex via loadHex → flashCalliope, picking the transport
      // the same way every flash does.
      await ensureBlocksRuntime({ force: true, name: 'blocks', loadHex: this.opts.loadHex });
      // Blocks is now on the device — the positive "program present" signal a
      // mini 2 over USB only can't otherwise obtain (no USB live comms to probe).
      this.blocksPresentKnown = true;
      this.update();
    } catch (err) {
      this.opts.onError?.(
        fillLabel(this.labels.flashFailed, { error: (err as Error)?.message ?? String(err) }),
      );
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    if (this.reprobeTimer) clearTimeout(this.reprobeTimer);
    setBannerExtra(null);
    setConnectionUiActive(false);
    setTransferProgram('blocks', null);
  }

  // ---- Derived values -------------------------------------------------------

  private get bleConnected() {
    return this.state.bleStatus === 'connected';
  }
  /** Includes the mini 2's J-Link serial and flash-only USB links. */
  private get usbConnected() {
    const s = this.state;
    return (
      s.usbStatus === 'connected' ||
      s.jlinkSerialStatus === 'connected' ||
      s.jlinkUsbStatus === 'connected'
    );
  }
  private get anyConnected() {
    return this.bleConnected || this.usbConnected;
  }
  private get flashing() {
    return this.state.status === 'flashing';
  }
  private get isV1() {
    return this.state.calliopeVersion === 'V1';
  }
  private get isV2() {
    return this.state.calliopeVersion === 'V2';
  }
  /**
   * A DAL board (mini 1 or 2) reached over Bluetooth alone can't be told
   * apart: Blocks then names both and still offers the transfer.
   */
  private get dalVersionUnknown() {
    return (
      this.bleConnected &&
      !this.usbConnected &&
      (this.isV1 || this.isV2) &&
      (this.state.versionAmbiguous === true || isNativeMode())
    );
  }
  /** A non-zero runtime version from the editor's handshake proves Blocks runs. */
  private get handshakeProvesBlocks() {
    return (
      this.deviceVersion !== undefined && this.deviceVersion > 0 && this.expectedVersion !== undefined
    );
  }
  /** The probe is ground truth; the handshake only counts until the probe says "not Blocks". */
  private get blocksConfirmed() {
    return this.confirmedBlocks || (this.handshakeProvesBlocks && !this.notBlocksConcluded);
  }
  private get versionKnown() {
    return this.blocksConfirmed && this.deviceVersion !== undefined && this.expectedVersion !== undefined;
  }
  private get probedRuntimeVersion() {
    return this.info?.type === 'blocks' ? this.info.runtimeVersion : undefined;
  }
  private get effectiveExpectedVersion() {
    return this.expectedVersion ?? FALLBACK_EXPECTED_VERSION;
  }

  private detectState(): DetectState {
    if (this.flashing || !this.anyConnected) return 'none';
    if (this.isV1 && !(this.opts.allowMini1?.() ?? false) && !this.dalVersionUnknown) {
      return 'unsupported-board';
    }
    // Mini 2 over USB only: DAL has no USB live comms, so USB is detect +
    // transfer and live comms is Bluetooth.
    if (this.isV2 && this.usbConnected && !this.bleConnected) {
      if (this.blocksPresentKnown || this.blocksConfirmed) {
        const probed = this.probedRuntimeVersion;
        const outdatedByProbe = probed !== undefined && probed < this.effectiveExpectedVersion;
        return outdatedByProbe ? 'outdated' : 'connect-ble';
      }
      return 'v2-transfer';
    }
    if (this.blocksConfirmed) {
      if (!this.versionKnown) {
        const probed = this.probedRuntimeVersion;
        if (probed !== undefined) {
          if (probed < this.effectiveExpectedVersion) return 'outdated';
          if (this.touchPreparing) return 'preparing-touch';
          return 'none';
        }
        return 'detecting';
      }
      if (this.outdated) return 'outdated';
      if (this.touchPreparing) return 'preparing-touch';
      return 'none';
    }
    return this.notBlocksConcluded ? 'not-blocks' : 'detecting';
  }

  private buildExtra(state: DetectState): BannerExtra | null {
    const l = this.labels;
    const lastFlashAt = this.state.lastFlashAt;
    const flashAction = {
      label: l.flashAction,
      busyLabel: l.flashBusy,
      run: () => this.flashBlocks(),
    };
    const connectBle = {
      label: l.v2ConnectBleAction,
      busyLabel: l.v2ConnectBleBusy,
      variant: 'ble' as const,
      // Aim the chooser at this mini when USB captured its friendly name.
      run: () => connectCalliope('ble', false, getState().friendlyName ?? undefined).then(() => undefined),
    };
    switch (state) {
      case 'detecting':
        return { id: 'blocks:detecting', tone: 'loading', title: l.detectingTitle, detail: l.detectingDetail };
      case 'preparing-touch':
        return { id: 'blocks:preparing', tone: 'loading', title: l.preparingTitle, detail: l.preparingDetail };
      case 'unsupported-board':
        return {
          id: 'blocks:unsupported-board',
          tone: 'info',
          title: l.requiresMini3Title,
          detail: l.requiresMini3Detail,
          dismissible: true,
        };
      case 'v2-transfer':
        return {
          id: `blocks:v2-transfer:${lastFlashAt ?? 0}`,
          tone: 'action',
          title: l.v2TransferTitle,
          detail: l.v2TransferDetail,
          action: flashAction,
          secondaryAction: connectBle,
          dismissible: true,
        };
      case 'connect-ble':
        return {
          id: 'blocks:connect-ble',
          tone: 'action',
          title: l.v2ConnectBleTitle,
          detail: l.v2ConnectBleDetail,
          action: connectBle,
          dismissible: true,
        };
      case 'not-blocks':
        return {
          id: `blocks:not-blocks:${lastFlashAt ?? 0}`,
          tone: 'action',
          title: this.dalVersionUnknown ? l.dalAmbiguousTitle : l.notBlocksTitle,
          detail: this.dalVersionUnknown ? l.dalAmbiguousDetail : l.notBlocksDetail,
          action: flashAction,
          dismissible: true,
        };
      case 'outdated':
        return {
          id: `blocks:outdated:${lastFlashAt ?? 0}`,
          tone: 'action',
          title: l.outdatedTitle,
          detail: fillLabel(l.outdatedDetail, {
            device: String(this.deviceVersion ?? this.probedRuntimeVersion ?? '?'),
            expected: String(this.expectedVersion ?? this.effectiveExpectedVersion),
          }),
          action: flashAction,
          dismissible: true,
        };
      default:
        return null;
    }
  }

  // ---- Effects --------------------------------------------------------------

  private update(): void {
    if (this.disposed) return;
    this.detection();
    const extra = this.active ? this.buildExtra(this.detectState()) : null;
    const key = extra ? `${extra.id}|${extra.tone}|${extra.title}|${extra.detail ?? ''}` : '';
    if (key !== this.lastExtraKey) {
      this.lastExtraKey = key;
      setBannerExtra(extra);
    }
  }

  /**
   * Re-detects what runs on the mini whenever it connects, is flashed or the
   * editor is shown again. Runs on every input change, but only acts when the
   * inputs it follows moved.
   */
  private detection(): void {
    const flashAt = this.state.lastFlashAt;
    const inputs = `${flashAt}|${this.active}|${this.anyConnected}|${this.flashing}`;
    if (inputs === this.lastDetectInputs) return;
    this.lastDetectInputs = inputs;
    const isActive = this.active;
    if (!this.anyConnected) {
      this.info = null;
      this.confirmedBlocks = false;
      // Keep the flashed-this-connection latch across the post-flash reboot
      // bounce, which can drop a mini 2's J-Link links for a moment.
      const justFlashed = typeof flashAt === 'number' && Date.now() - flashAt < 30_000;
      if (!justFlashed) this.blocksPresentKnown = false;
      this.resetDetection();
      this.probedFlashAt = flashAt;
      this.wasActive = isActive;
      return;
    }
    if (!isActive) {
      this.probedFlashAt = flashAt;
      this.wasActive = isActive;
      return;
    }
    if (this.flashing) return;
    const flashed = flashAt !== this.probedFlashAt;
    const becameActive = !this.wasActive;
    this.probedFlashAt = flashAt;
    this.wasActive = isActive;
    if (flashed || becameActive) {
      this.confirmedBlocks = false;
      this.info = null;
      this.resetDetection();
    }
    void this.probe();
  }

  private resetDetection(): void {
    this.probeAttempts = 0;
    this.notBlocksConcluded = false;
    if (this.reprobeTimer) {
      clearTimeout(this.reprobeTimer);
      this.reprobeTimer = null;
    }
  }

  /** Counts a non-positive probe and either probes again or concludes "not Blocks". */
  private scheduleRetryOrConclude(): void {
    this.probeAttempts += 1;
    if (this.probeAttempts >= MAX_DETECT_PROBES) {
      this.notBlocksConcluded = true;
      return;
    }
    this.scheduleReprobe();
  }

  /** Probes again without counting towards "not Blocks" (comms not up yet). */
  private scheduleReprobe(): void {
    if (this.reprobeTimer) clearTimeout(this.reprobeTimer);
    this.reprobeTimer = setTimeout(() => {
      this.reprobeTimer = null;
      void this.probe();
    }, REPROBE_DELAY_MS);
  }

  private async probe(): Promise<void> {
    if (this.probing || this.disposed) return;
    this.probing = true;
    try {
      await new Promise((r) => setTimeout(r, 250)); // let a fresh post-flash GATT settle
      if (this.disposed) return;
      this.info = await getRunningProgramType();
      if (this.info?.type === 'blocks') {
        this.confirmedBlocks = true;
        return;
      }
      if (this.confirmedBlocks) return;
      if (this.anyConnected && this.active) {
        if (this.info?.reason === 'comms-unavailable') this.scheduleReprobe();
        else this.scheduleRetryOrConclude();
      }
    } catch {
      this.info = { type: 'unknown' };
      if (this.anyConnected && this.active) this.scheduleRetryOrConclude();
    } finally {
      this.probing = false;
      this.update();
      // Keep probing while the mini stays connected and the editor shown, as
      // Campus's BlocksBannerSource did (its effect re-ran whenever a probe
      // ended): a probe that missed is corrected by the next one, so a
      // concluded "no Blocks program" does not stick once the program answers,
      // and an outdated runtime shows as soon as its version is read.
      if (!this.disposed && this.anyConnected && this.active && !this.flashing) {
        void this.probe();
      }
    }
  }
}
