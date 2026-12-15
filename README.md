# @calliope-edu/mini-connection-widget

Calliope mini connection layer on top of
[`@microbit/microbit-connection`](https://github.com/microbit-foundation/microbit-connection).
Adds Calliope hardware support, simultaneous USB+BLE tracking, automatic
flash routing, and a framework-agnostic store.

Status: **vanilla store API stable; the Svelte 5 UI ships — see
[Host contract](#host-contract) for what a consumer must mount.**

## What it does

- **Simultaneous USB and BLE** — both transports tracked independently with
  per-channel status, capability flags, device names, and errors.
- **Automatic flash routing** — `flashCalliope(hex)` picks BLE if it's
  connected and OS-paired (preserves the bond), otherwise USB, otherwise
  prompts for a USB cable.
- **Stale-bond detection** — distinguishes *never-paired* from *stale-bond*
  (typical after a USB full-flash) and surfaces a distinct error.
- **Smart picker recovery** — works around Chrome's "no devices" trap by
  clearing cached device state before showing the picker.
- **Framework-agnostic store** — Svelte-`subscribe`-compatible. Svelte uses
  `$store` directly; React `useSyncExternalStore`; Vue a watcher.

## Multi-platform

The underlying lib delegates BLE to
[`@capacitor-community/bluetooth-le`](https://github.com/capacitor-community/bluetooth-le)
and USB to WebUSB, so the same code runs across:

| Target | How |
|---|---|
| Web (browser) | Capacitor BLE plugin's web fallback → `navigator.bluetooth`; WebUSB direct |
| iOS app | Capacitor host + native CoreBluetooth |
| Android app | Capacitor host + native Android BluetoothManager |
| Tauri / Electron (desktop) | WebView's Web Bluetooth / WebUSB; Capacitor deps lie dormant |

## Install

Not published to npm — consume as a git pin (what both shipping apps do), a
local checkout (`link:`), or a vendored copy. With pnpm:

```jsonc
// app/package.json
{
  "dependencies": {
    // Pin a release tag (or a commit on calliope-main). A build workflow
    // replaces both pins with its channel's state through calliope-ui's
    // resolve-calliope-deps action (see Branches and releases); a superrepo
    // overlay can rewrite it to workspace:* for local widget work.
    "@calliope-edu/mini-connection-widget":
      "github:calliope-edu/mini-connection-widget#v0.3.0",
    // The Svelte UI is built from calliope-ui: a release within the
    // peerDependencies range (>=0.1.0 <1.0.0), or a commit on its
    // calliope-main from v0.1.0 on.
    "@calliope-edu/ui":
      "github:calliope-edu/calliope-ui#v0.1.0"
  }
}
```

That is all: the widget brings `@microbit/microbit-connection` (Calliope's
fork, see [microbit-connection](#microbit-connection)) and the Capacitor
packages it needs as its own dependencies. The app neither pins nor patches
them. Its code imports everything through the widget, so it needs no copy of
its own; an app that did would get upstream's unpatched release.

### calliope-ui (the UI's look)

Every Svelte component here (`ConnectButton`, `ConnectionPanel`, the banner,
the six modals, `CommsPanel`) is
built from [calliope-ui](https://github.com/calliope-edu/calliope-ui)
(`@calliope-edu/ui`): `Dialog`, `ChoiceList`, `Button`, `Popover`,
`StatusDot`, `ProgressBar`, `Tabs`, `Icon`, and colours only through its
`--cui-*` tokens. It is an optional peer dependency (only the UI needs it), so
the host installs it and loads its CSS once, app-wide:

```ts
// e.g. the root +layout.svelte
import '@calliope-edu/ui/styles.css'; // brings tokens.css with it
```

Without the tokens the components render unstyled (no colours, no spacing).
The host's calliope-ui must be within the peerDependencies range: the widget uses
library variants (the pill switch, the bar buttons) whose tokens only newer
`tokens.css` files carry, and an older one leaves those parts without colour.
Load `styles.css`, not only `tokens.css`: the toolbar marks its bar with
`data-surface="subtle"`, and the rule that makes the bar buttons stand off it
(white on the grey bar, ink on the dark grey one) lives in `styles.css`.
The UI follows calliope-ui's `data-theme`: light by default, dark inside any
`data-theme="dark"` subtree. `ConnectButton` draws its trigger in the dark
theme by default (it sits in dark headers; `theme="light"` or `"inherit"`
changes that), and its panel too (`panelTheme`; `ConnectionPanel` alone takes
`theme`). The dialogs and the banner follow the page.

### Vite setup

This package ships **unbuilt source** — its entry is `src/index.ts` and it
imports `.svelte` files, which esbuild has no loader for. Two settings are
required, and the second is easy to miss:

```js
// vite.config.js
optimizeDeps: {
  // Without this the dep optimizer tries to prebundle the widget and fails.
  // calliope-ui ships Svelte source as well.
  exclude: ['@calliope-edu/mini-connection-widget', '@calliope-edu/ui'],
  // Excluded means Vite never crawls the widget's imports, so its transitive
  // deps go un-prebundled too. nrf-intel-hex (MemoryMap, used by four widget
  // modules) ships a UMD `browser` build with no ESM exports, which Vite
  // prefers over its `module` entry — the import then dies with "does not
  // provide an export named 'default'". Force-include it.
  include: ['nrf-intel-hex'],
},
// Only when consuming the widget from a checkout outside node_modules:
server: { fs: { allow: ['..'] } },
// With a linked widget checkout, also dedupe calliope-ui so the widget and
// the app share one copy:
resolve: { dedupe: ['svelte', '@calliope-edu/ui'] },
```

## Usage

```ts
import {
  calliopeState,
  connectCalliope,
  disconnectAndForget,
  flashCalliope,
  initializeCalliopeConnection,
  sendSerialLine,
  onSerialLine,
} from '@calliope-edu/mini-connection-widget';

initializeCalliopeConnection();         // once at app startup

await connectCalliope('usb');           // both transports can be open
await connectCalliope('ble');

await flashCalliope(hexString);         // auto-routed
const unsub = onSerialLine((line) => console.log(line));
```

### Core API

`src/index.ts` is the full surface; these are the pieces every host touches.

```ts
// Stores (Svelte-`subscribe` compatible)
calliopeState: Readable<CalliopeState>
calliopeLog: Readable<CalliopeLogEntry[]>
calliopeUsbPlugRequest: Readable<UsbPlugRequest | null>

// Actions
initializeCalliopeConnection(): void
connectCalliope(transport?: 'usb' | 'ble', forceChooser?: boolean, nameFilter?: string): Promise<void>
disconnectAndForget(transport: 'usb' | 'ble'): Promise<void>
flashCalliope(hex: string, name?: string, preferredTransport?: 'usb' | 'ble', opts?: FlashOptions): Promise<void>
sendSerialLine(line: string): Promise<void>
onSerialLine(cb: (line: string) => void): () => void
// The same line pair carried over the CMSIS-DAP RAM mailbox instead of the
// UART — for mini 3 programs whose serial belongs to a WLAN module (USB only;
// BLE keeps using serial). Inert until startIotExchange(): subscribing alone
// never touches the DAP bus. Lines are latin1; host→device is capped at 64
// bytes and an over-long line is REFUSED (false), never truncated — check with
// iotLineFits() before composing one.
startIotExchange(): void
sendIotLine(line: string): Promise<boolean>
onIotLine(cb: (line: string) => void): () => void
isIotAvailable(): boolean
iotLineFits(line: string): boolean
clearCalliopeLog(): void
// Save a hex to the downloads folder — also what a host should use for
// MakeCode's "Als Datei herunterladen" (see Host contract). Don't hand-roll
// it: revoking the object URL right after click() can cancel the download.
downloadHexFile(hex: string, name: string): void
```

### Simulated mini (dev mode)

With `<ConnectButton advanced>` (Campus: debug mode, `?debug=1` or
Ctrl+Shift+D) the connection panel offers a **simulated Calliope mini**: a
mini 3 on USB without hardware, to try a host and its editors without a device.
While it is on it holds the USB link (a real one is closed first, its
permission kept), and the widget's own state and API behave as with a real
mini:

- `calliopeState` shows it connected over USB (`usbDeviceName` "Simulated
  Calliope mini 3", a fixed friendly name and pattern).
- `flashCalliope` plays a USB flash (phases, progress); afterwards the mini runs
  what was flashed: the ML data program for `ml-data-program`, the Blocks
  runtime for `blocks…` or a forced full flash, an unknown program otherwise.
- The ML data program streams real serial frames (MOTION every 20 ms, BUTTON,
  ML_INFO every second) through `onMlDataFrame`, so Campus relays them to the
  KI-Training trainer as from a real mini.
- `getRunningProgramType` and `programType` report the simulated program. The
  Blocks runtime and other programs are only reported: they run nothing and
  answer nothing, so the Blocks editor gets no sensor values from it.

The panel plugs its cable in and out, switches its program, moves it (still,
shake, circle) and presses its buttons. Bluetooth is not simulated. The
simulation lasts for the tab (sessionStorage) and ends when `advanced` turns
off. Hosts can drive it with `setSimulatedMiniOn`, `setSimulatedUsb`,
`setSimulatedProgram`, `setSimulatedMotion`, `pressSimulatedButton` and the
`simulatedMini` store.

## Host contract

The Svelte UI is **not** self-mounting. Each modal below is a singleton driven
by a store that carries a pending promise or callback, so a modal the host
doesn't render is a flow that dead-ends. Mount all of them once, app-wide:

```svelte
<ConnectionBanner container={someElement} />
<UsbPlugRequestModal />
<ConnectionChoiceModal />
<BleOfflineModal />
<Mini2FlashFallbackModal />
<Mini2SerialOfferModal />
<Mini12VersionModal />
```

| Component | Omitting it means |
|---|---|
| `ConnectionChoiceModal` | `flashCalliope()` awaits `awaitConnectionChoice()` when nothing is connected. **No modal → the flash hangs forever.** |
| `ConnectionBanner` | The only component that reaches `confirmReplug()`. A dropped USB link sits on "reconnecting" with no way out. Also owns the connect prompt and the post-reload recovery resume. |
| `Mini2FlashFallbackModal` | A failed mini 2 USB transfer has no retry / download-instead exit. |
| `Mini2SerialOfferModal` | A mini 2 linked flash-only never gets its CDC port offered. |
| `Mini12VersionModal` | The BLE RAM-fit gate can't ask mini 1 vs mini 2 and cancels the flash. |
| `UsbPlugRequestModal` | The "plug in the cable" prompt never appears. |
| `BleOfflineModal` | No Triple Reset guidance when BLE can't be reached. |

A host may render its own component off the same store instead of one of
these — a dialog in its own design, say. What isn't optional is that
*something* resolves each request.

**Banner placement.** By default the banner is a fixed top-centre toast on
calliope-ui's overlay layer (`--cui-z-index-overlay`: above the page header,
below dialogs and popovers). If your app has a header above that, pass
`container` — an element with `position: relative` — and the banner positions
itself inside it instead.

**Look.** Dialogs are calliope-ui `Dialog`s (focus trap; Escape, the scrim and
the close button cancel the request like "Abbrechen"). USB and Bluetooth carry
no colour of their own: green and blue are status colours in calliope-ui, so
transports are told apart by their `usb` / `bluetooth` icons and a word.

**App mode.** Inside the iOS / Android shells (`calliopeState.nativeMode`, set
once at load from the injected native bridge) the host app owns the connection,
so the widget drops every affordance that would let the user steer it:
`ConnectButton` renders nothing at all — no trigger, hence no panel and no
floating window — and the banner's "Verbinde…" state offers only the X, no
"Abbrechen". The banner is the whole UI surface in app mode. Hosts don't need
to branch on this; keep mounting the same components.

### Host-declared context

Owner-gated setters: pass a stable owner id, clear with the same id on unmount.
A clear from a stale owner is a no-op, so editor switches are race-free.

```ts
setConnectionUiActive(true)                    // a device is relevant here → banner may prompt
setTransferProgram(owner, { run })             // renders the panel's "Programm übertragen"
setSerialConsumer(owner, true)                 // this view reads serial → enables the mini 2 offer
setBannerExtra({ id, tone, title, action })    // host-specific banner content
setBannerContainer(el)                         // alternative to the `container` prop
setDapOwner('blocks' | 'makecode' | null)      // arbitrates the shared CMSIS-DAP bus
setBleFlashEnabled(false)                      // BLE stays comms-only; USB + download for flashing
setUsbPickerAllDevices(true)                   // dev escape hatch: drop USB picker filters
```

### Labels

Every visible string in the Svelte UI is a key of `ConnectLabels`; German is
the default (`DEFAULT_LABELS`), and the widget ships a complete English set
(`EN_LABELS`). Set the labels once, app-wide, and they reach every component —
the singletons above included. A host in German or English only picks one of
the two:

```ts
import { DEFAULT_LABELS, EN_LABELS, setConnectLabels } from '@calliope-edu/mini-connection-widget';

setConnectLabels(locale === 'en' ? EN_LABELS : DEFAULT_LABELS);
```

A host with other languages, or its own wording, passes its own texts:

```ts
import { setConnectLabels } from '@calliope-edu/mini-connection-widget';
import { m } from './paraglide/messages';

function applyConnectLabels() {
  setConnectLabels({
    cancel: m.cancel(),
    choiceTitle: m.connect_choice_title(),
    // Keys with a placeholder are functions taking one params object — the
    // shape Paraglide messages have, so they pass straight through.
    choiceText: m.connect_choice_text,         // ({ fileName }) => string
    mini2FallbackText: m.connect_mini2_failed, // ({ fileName, attempts, drive }) => string
    // …
  });
}
applyConnectLabels();
onLocaleChange(applyConnectLabels);
```

- **Reactive.** `connectLabels` is a store; mounted components re-render the
  moment `setConnectLabels` is called. Call it again after every locale switch
  — that is also what re-renders the function-valued keys, which read the
  locale only when called.
- **Replaces, doesn't merge.** Each call replaces the previous set. A key the
  new set leaves out (or sets to `undefined`) falls back to German, never to
  the previous language. `setConnectLabels()` resets to the defaults.
- **Placeholders.** `fileName` (and `drive`, the "MINI" drive) render bold, the
  code examples in the comms log as `<code>`, always as text — a translation
  never needs markup. Counts (`attempts`, `rows`, …) arrive as numbers, so a
  message can pluralise on them.
- **`labels` prop.** `ConnectButton` and `ConnectionPanel` still take a
  `labels` prop (`Partial<ConnectLabels>`); it wins over the registry for that
  instance.

The full key list with the German defaults is `src/ui/labels.ts`, the English
set `src/ui/labels-en.ts`.

- **Connection errors.** `calliopeState.usbError` / `bleError` carry a
  `ConnectionError` — a `code` (`'usb-device-in-use'`, `'ble-failed'`, …), not
  a sentence. The panel words it through the `error…` keys
  (`CONNECTION_ERROR_LABELS` maps code → key; `connectionErrorText(labels,
  error)` does it for a host's own UI). A ready-made `message` — a raw browser
  error the widget doesn't recognise, or a native host's own text — is shown
  as it comes.

Not covered: the host-fed banner content (`setBannerExtra`), which the host
words itself.

### Gotchas

- **`status === 'connected'` is not "serial works".** The rollup also reports
  connected for a mini 2 linked flash-only (`jlinkUsbStatus` up, no CDC port).
  Gate serial writes on `usbStatus` / `jlinkSerialStatus` / `bleStatus` — the
  three transports `sendSerialLine` actually routes over.

## MakeCode host (`/makecode` subpath)

The connection side of embedding `makecode.calliope.cc` as a `controller=2`
iframe: its URL and the bridges to the connected mini. It lives behind a subpath
so the main entry stays free of the `@microbit/makecode-embed` peer dependency —
apps that don't embed MakeCode never pull it in.

The frame driver, the toolbar and the share dialog live in calliope-ui
(`@calliope-edu/ui/makecode`: `createMakeCodeDriver`, `MakeCodeToolbar`,
`MakeCodeShareModal`, `MakeCodeLabels`), one source for Campus and Teachable.
The driver knows no connection; hand it the widget's flash and file download:

```ts
import { createMakeCodeDriver } from '@calliope-edu/ui/makecode';
import { flashCalliope, downloadHexFile } from '@calliope-edu/mini-connection-widget';

createMakeCodeDriver({
  iframe,
  controllerId: 'CalliopeTeachable',
  initialProjects,
  onWorkspaceSave,
  onDownload: ({ hex, name }) => void flashCalliope(hex, name),
  onSave: ({ hex, name }) => downloadHexFile(hex, name),
});
```

```ts
import {
  makeCodeIframeUrl,
  makeCodeEditorOrigin,
  createSerialMonitorBridge,
  JacdacHost,
} from '@calliope-edu/mini-connection-widget/makecode';
```

| Module | What it covers |
|---|---|
| `iframe-url` | The editor URL, including the `parentOrigin` param that puts the host in pxt's `_allowedOrigins` — without it the editor silently drops every `messagepacket` the host posts. |
| `project` | Pure pxt.json helpers: Calliope headers, extension list/remove, `v1`/`v2`/`v3` board revision, structural validation. |
| `serial-bridge` | Device serial → the editor's serial monitor, as the same `{type:'serial'}` message pxt's own reader posts. Declares `setSerialConsumer` so a flash-only mini 2 gets the widget's serial offer, and pauses while the Blocks LIVE runtime owns the link. |
| `jacdac-host` | Jacdac frames between the device and pxt's Jacdac message simulator. |

The host still owns program storage, workspace-sync policy and program
switching — those differ per app and deliberately stay in the app.

**Feeding the simulator.** `sendSerialLineToEditor` posts a line the editor's
serial monitor always shows, but the running simulator only receives it on a pxt
carrying the `simdriver` fix that forwards non-`sim` serial messages to the
simulator frames (upstream drops them: `case 'serial': break`). The Calliope
target additionally needs `SerialState.receiveData` to actually buffer the
payload and raise `MICROBIT_SERIAL_EVT_DELIM_MATCH`.

## Editor hosts (`/host` subpath)

The host side of the editors' device protocols: what a page does for an
editor whose device library is a puppet of its host. Moved here from
calliope-campus, behaviour unchanged.

```ts
import {
  CalliopeRemoteHost,     // calliope.read/write/subscribe for Blocks (and Snap!)
  CalliopeHostSignals,    // setActive / rehandshake / onConnect / rearmInputs
  BlocksRuntimeBanner,    // "transfer the Blocks program", outdated, mini 2 hints
  startBlocksInPageHost,  // all three for the Blocks editor in the same page
  pythonBoardId,          // the MicroPython board id for the detected mini
  setHostLogger,
} from '@calliope-edu/mini-connection-widget/host';
```

`CalliopeRemoteHost` answers an iframe (`{ iframe, origin }`, as Campus uses
it) or any target (`{ post }`). `BlocksRuntimeBanner` is Campus's
`BlocksBannerSource` as a plain class, with German and English texts
(`BLOCKS_BANNER_LABELS_DE` / `_EN`).

## Prebuilt widget (`pnpm build:bundle`)

For editors that are not Svelte apps on their own address (the Blocks editor
in scratch-gui, the MicroPython editor): `pnpm build:bundle` writes
`dist/bundle/connection-widget.js`, one script with Svelte, calliope-ui and the
Calliope's microbit-connection fork inside and its styles injected by itself
(calliope-ui's `--cui-` tokens and the components' scoped styles; nothing
that restyles the page). It defines `window.CalliopeConnectionWidget`
(`src/bundle/index.ts`):

```js
const w = window.CalliopeConnectionWidget;
const widget = w.mount({ language: 'de' });       // button (top right), banner, dialogs, toasts
w.startBlocksHost({ loadRuntimeHex });              // Blocks: answers scratch-vm's CalliopeRemote in this page
await w.flash(hex, 'main', { programHasBle: false }); // MicroPython: transfer a program
w.onSerialData(chunk => …); w.sendSerialData('…');
widget.openPanel();                                 // the editor's own connection button
```

Editors load it only when they run on their own; inside Campus the page around
them has the widget. Their build workflows get it from the composite action
`.github/actions/bundle` (`with: { ref, path }`, output `commit`), which
builds it in this repository's own install.

## microbit-connection

The widget runs on Calliope's fork of
[`@microbit/microbit-connection`](https://github.com/microbit-foundation/microbit-connection),
[calliope-edu/mini-connection](https://github.com/calliope-edu/mini-connection):
upstream's release (now 1.0.3) on its branch `calliope-main`, with Calliope's
changes as commits on top and the library's build committed. `package.json`
names it as a regular dependency, by commit:

```json
"@microbit/microbit-connection": "github:calliope-edu/mini-connection#<sha>&path:/packages/microbit-connection"
```

**Why a fork and not a patch.** Until 1.0.3 the widget carried a `pnpm patch`
and asked every app to copy it, because pnpm applies `patchedDependencies`
only from the root project and the library was a peer dependency. The copies
drifted apart (Teachable Machine's still decoded USB serial with
`TextDecoder("iso-8859-1")`, long after the widget had fixed that). With the
fork as the widget's own dependency there is one patched library for every
app, Campus, Teachable Machine and the prebuilt bundle alike; nothing to copy.
A fork also holds the changes as reviewable commits that go upstream as pull
requests one by one, and matches how Calliope's other library forks
(scratch-vm, makecode-embed) work (plan: `docs/design/2026-editor-channels.md`
in calliope-campus, "Library forks").

Why it installs reliably: the fork commits `packages/microbit-connection/build`
and its package has no lifecycle scripts, so pnpm only downloads the commit's
tarball from codeload.github.com and takes the package from that path; nothing
is built on install. The lockfile records that tarball, so
`pnpm install --frozen-lockfile` works in plain clones and in CI. The
`path:` part of the specifier needs pnpm (9 or newer); the widget and the apps
using it all install with pnpm.

The changes the fork carries (each one commit on `calliope-main`):

| Change | Why |
|---|---|
| Segger J-Link VID/PID in the WebUSB filters | The Calliope mini 2.0 and 2.1 carry J-Link instead of DAPLink; upstream's micro:bit VID/PID alone hides them. |
| `Calliope mini` name prefix in the Bluetooth picker | Upstream lists only `BBC micro:bit` and `uBit`. |
| Lenient `getBoardVersion` | Upstream throws on any model number but `BBC micro:bit`/`BBC micro:bit v2`; the Calliope mini reports `Calliope mini V2`/`V3`. Accepts `calliope mini` and `v2`, takes V2 for unknown ones. |
| `partialFlashing` in the Bluetooth `optionalServices` (upstream PR prepared) | Web Bluetooth grants only the services declared at `requestDevice`. |
| DAPLink serial byte for byte (`usb/daplink.ts`) | Reads map each byte to one char code (Latin-1); UTF-8 turned `0xFF`, the start of every Blocks frame, into U+FFFD. `serialWrite` also takes a `Uint8Array` and sends it unchanged. The prepared upstream PR solves this differently (a `bytes` field); the widget moves to it once it lands. |
| Reset after a partial flash always runs (upstream PR prepared) | Upstream skipped it when `reinit` or restarting serial threw, leaving the board halted with a dark display. Errors are logged and rethrown when the flash itself succeeded. |
| Verified partial flash (upstream PR prepared) | Pages that did not stick are flashed again (two more rounds), then it throws so the caller falls back to a full flash. |
| Progress `1` means done | Full flash reports `1` after `FLASH_CLOSE`/`FLASH_RESET`, partial flash after verification and UICR. |

### Changing or updating microbit-connection

1. In the fork: branch off `calliope-main`, change `packages/microbit-connection/src`,
   run `npm run build:lib` and commit `build/` with the change (its CI checks
   they match). For a new upstream release, merge its tag (`git merge vX.Y.Z`),
   resolve, rebuild. Merge into `calliope-main`.
2. Here: put the new `calliope-main` commit into the specifier in
   `package.json`, `pnpm install`, test, commit `package.json` and the
   lockfile. If upstream's peer dependencies (Capacitor) moved, move the
   widget's Capacitor dependencies with them.
3. The apps take it with the next widget pin; they change nothing themselves.

When upstream merges one of the prepared pull requests, the next upstream
merge into the fork drops the Calliope commit for it.

## Branches and releases

The widget follows the scheme of the Calliope editors (plan:
`docs/design/2026-editor-channels.md` in calliope-campus) with two channels:

- **dev**: every commit on `calliope-main`, the only long-lived branch. Work
  branches off `calliope-main` and merges back into it. Dev builds of the
  editors and campus-dev take its newest commit.
- **live**: release tags `vX.Y.Z` (SemVer). Live builds of the editors take
  the newest tag within the major version they pin; a Campus release sets the
  newest tag. calliope-ui's `resolve-calliope-deps` action does both.

A release is cut by the release workflow (`.github/workflows/release.yml`),
never by hand: it runs the tests and the type check of the newest commit on
`calliope-main` against the newest calliope-ui release within the pinned
major, sets `version` in `package.json`, commits it as
`chore(release): vX.Y.Z`, tags it and publishes a GitHub release with
generated notes and the calliope-ui release it was tested against. Its last
step rebuilds the apps' live builds on their newest tags and their dev builds.

```sh
gh workflow run release.yml -R calliope-edu/mini-connection-widget -f bump=minor   # or patch, major, X.Y.Z
```

Bump `major` for breaking changes (a removed or renamed export, store field,
component prop or label key), `minor` for new features, `patch` for fixes.
While the major is 0 every release counts as compatible. Release order across
the repos: calliope-ui → widget → editors → Campus, so release calliope-ui
first when the widget needs one of its changes.

**Rebuilds.** Every push to `calliope-main` rebuilds the dev builds of the
apps that use the widget (`.github/workflows/dispatch-builds.yml`), a release
also their live builds. Both run calliope-ui's `dispatch-calliope-builds`
action; the list of apps and the GitHub App it needs are described in
[its README](https://github.com/calliope-edu/calliope-ui/tree/calliope-main/.github/actions/dispatch-calliope-builds).

**calliope-ui.** `peerDependencies` states the calliope-ui releases the
widget works with (`>=0.1.0 <1.0.0`); the pin under `devDependencies` only
serves local development. CI (`.github/workflows/ci.yml`) runs `pnpm test` and
`pnpm check` three times: with the pinned calliope-ui, with the newest
calliope-ui release within the pinned major (must pass), and with the newest
commit on calliope-ui's `calliope-main` (only warns). The unit tests render
the UI against stand-ins (`test/ui-stub/`); `pnpm check` (svelte-check)
type-checks `src/` against the real library, so a component, prop or icon the
widget uses that calliope-ui dropped or renamed fails there. When calliope-ui
releases a new major, CI warns; move the pin and the peer range up once the
checks pass with it.

## Roadmap

1. **Web component widget** — Svelte-built `<calliope-mini-connection>`
   element so any framework can mount the status panel without owning
   Svelte. (The prebuilt widget above covers the editors for now.)
2. **Capacitor mobile shells** — ship as iOS/Android apps. Native-bonded
   BLE handles the "macOS can't see Calliope in pairing mode" and "stale
   OS bond after USB flash" pain points the web version works around.
3. **Upstream PRs** for the generic commits of the microbit-connection fork
   (configurable name prefixes, configurable USB VID/PID filters, opt-in
   lenient model-number parsing).
4. **Read the on-device data log over BLE** — the MicroBit Utility Service
   (`e95d0001…`) already exposes the flash log; the widget just needs a client.
   Protocol + plan written up in
   [`docs/ble-datalogger-readback.md`](./docs/ble-datalogger-readback.md).

## License

MIT
