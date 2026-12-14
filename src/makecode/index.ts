/**
 * MakeCode host integration — the connection side of embedding
 * makecode.calliope.cc as a controller=2 iframe: its URL, the serial monitor and
 * Jacdac bridges to the connected Calliope mini, and pxt.json helpers.
 *
 * The frame driver, the toolbar and the share dialog live in calliope-ui
 * (`@calliope-edu/ui/makecode`); hand its `createMakeCodeDriver` the widget's
 * `flashCalliope` and `downloadHexFile` as `onDownload` / `onSave`.
 *
 * Imported as `@calliope-edu/mini-connection-widget/makecode` so the main entry
 * stays free of the `@microbit/makecode-embed` peer dependency: apps that don't
 * embed MakeCode never pull it in.
 *
 * The host still owns its own program storage, workspace-sync policy and
 * program-switch strategy — those differ per app and deliberately stay there.
 */

export {
  makeCodeIframeUrl,
  makeCodeEditorOrigin,
  type MakeCodeIframeUrlOptions,
} from './iframe-url';

export {
  CALLIOPE_TARGET,
  CALLIOPE_TARGET_VERSION,
  createCalliopeHeader,
  randomHeaderId,
  parseExtensions,
  removeExtension,
  getHardwareVersion,
  setHardwareVersion,
  isStructurallyValidProject,
  type CalliopeHardwareVersion,
  type CreateHeaderOptions,
  type MakeCodeExtension,
  type MakeCodeProjectLike,
} from './project';

export {
  createSerialMonitorBridge,
  sendSerialLineToEditor,
  type SerialMonitorBridge,
  type SerialMonitorBridgeOptions,
} from './serial-bridge';

export {
  JacdacHost,
  type JacdacHostOptions,
  type JacdacLogDirection,
  type JacdacLogLevel,
} from './jacdac-host';
