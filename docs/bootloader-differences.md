# Calliope bootloader vs. micro:bit bootloader

Two different Bluetooth bootloaders reach Calliope minis, depending on which editor last flashed the
mini over **USB** (a Bluetooth transfer never replaces the bootloader). This page lists what Calliope's
own bootloader does differently from the unchanged micro:bit one, what each difference means for users,
and how sure we are of it.

Evidence tags: **[measured]** on a real Calliope mini 2, **[binary]** read from the shipped bootloader
image, **[source]** read from the source code. Background and the editors' state:
[bluetooth-firmware-fixes.md](bluetooth-firmware-fixes.md).

## Short version

- **Mini 1/2:** Calliope's "original" bootloader (`target-calliope-mini-classic-gcc` `v1.2.4`) **is** the
  micro:bit bootloader, byte for byte (md5 `7be5de96`). The repaired one (`open_link`, `v1.2.7`, md5
  `7ee2550f`) differs from it in four ways that matter: a DFU service browsers may use, open advertising,
  a waiting display and progress bar, and two minutes instead of one before it gives up. Several other
  changes in `v1-bootloader-src` only repair Calliope's own rebuild and bring it back to what the
  micro:bit binary already did.
- **Mini 3:** every shipped editor has the original micro:bit V2 bootloader (md5 `b6b60be3`), except
  MakeCode 8.2.4/8.2.5 (`open-link-2`). The original works for browser transfers from programs that need
  no pairing. The fixes that would still matter are in no build or were never built.

## Which bootloader is on a mini

`D:/tmp/ble-research/work/hexbl.py <hex>` names the bootloader in a hex file (local tool, not in the
repository). Bootloader region: `0x3C000`–`0x3FBFF` (mini 1/2), `0x77000`… (mini 3).

| md5 (region, trailing `FF` stripped) | What | Where |
|---|---|---|
| `7be5de96` | micro:bit bootloader (`yotta-target-bbc-microbit-classic-gcc`, unchanged since 2020) | MakeCode 9 (`v9.1.2`), MakeCode 8.1 live/beta, Calliope target `v1.2.4` |
| `09e0e27f` | Calliope, intermediate build (`v1.2.6`, target branch `master`) | no editor file checked |
| `7ee2550f` | Calliope, current (`open_link` = `v1.2.7` = `v1-bootloader-src` `0bbb0ea`) | Blocks, KI-Training (ML data program), Python, MakeCode 8.2.x |

On the device, the service list tells them apart: `00001530-1212-efde-1523-785feabcd123` is the
micro:bit bootloader, `e95d1530-251d-470a-a062-fa1922dfa9a8` is Calliope's [measured].

## Mini 1 and 2 (nRF51822, DAL)

### Real differences

| Difference | What it does for users | What goes wrong without it | Evidence |
|---|---|---|---|
| **DFU service `e95d1530` instead of `00001530`** (`d429280`) | A full transfer over Bluetooth works from a browser. | Browsers refuse `00001530` (Web Bluetooth blocklist: Nordic's unsigned update service). The widget reaches the bootloader, finds no usable service, gives up after 7 attempts and shows the USB prompt. Native apps and Python are not affected. | [binary] UUID bytes in both images; [measured] 2026-12-16 in Chrome (repro #6) and today with Python: stock lists `00001530`, Calliope `e95d1530`. |
| **Open advertising** (`d429280`: shared peer data ignored) | The waiting bootloader is visible to everyone, named `DfuTarg`, with its service in the advert. A reloaded page, another computer or a phone can still find and finish it. | The micro:bit bootloader takes over the connection data the program hands over and advertises **directed** at the computer that started the transfer: no name, no service, invisible to others and to Chrome's device chooser. With a paired program (MakeCode 8.1) it accepts only the paired computer. | [measured] today: stock adverts carry no name or services, Calliope's carry `DfuTarg` + `e95d1530`; [source] `advertising_start()` (directed if no IRK, whitelist if IRK). The same computer can still connect to the stock one (repro #6: Chrome connected, then found no usable service). |
| **Time before it gives up and returns to the program** | Calliope waits about **2 minutes** for a transfer to start. | The micro:bit bootloader goes back to the old program after about **67 s** (50 directed adverts of 1.28 s), so a slow reconnect or a user who takes a while loses the window. | [measured] stock 67.3 s and 67.5 s, Calliope 122.9 s (once), each without a connection; [source] `APP_DIRECTED_ADV_TIMEOUT 50`, `DFU_TIMEOUT_INTERVAL 120000` ms. The "about 90 s" in repro #6 was with the widget reconnecting in between. |
| **Display: "+" while waiting, 5×5 progress bar** (`ea82e53`, `5298093`, `86a9155`, `9ee8582`) | The user sees that the mini waits for a transfer and how far it is; first LED lights right at the start. | The micro:bit bootloader has no display code at all. The LEDs that stay lit are whatever the program last drove on the pins before it handed over: random-looking LEDs on a Calliope (owner's photo), frozen until the end. After a failed transfer and a reset the display is dark, and the mini looks dead though it is waiting. | [binary] stock image has no GPIO or timer register address, Calliope's uses GPIO and TIMER1; [source] Calliope display code. "Leftover pin state" is our reading, not measured. |

### Listed as differences, but the same in both

These changes are real in `v1-bootloader-src`, but they repair Calliope's own rebuild of the
bootloader. The micro:bit binary already behaves this way, so they give nothing over it.

| Change | What it does for users | What goes wrong without it | Evidence |
|---|---|---|---|
| Clean restart before DFU (`d429280`, `0xB1` → `0xB2` + reset) | Calliope's bootloader starts reliably from a running program. | Only Calliope's build needs it: its display timer crashes on the program's leftover hardware state. The micro:bit bootloader starts fine from a DAL program without it. | [source] commit text; [measured] stock bootloader entered from a MakeCode 9 program every time (4 times today, several on 2026-12-16). |
| Memory layout for the 16 KB mini 1 (`ea82e53`) | Bluetooth works in the bootloader on a mini 1. | Calliope's first rebuild put the stack at `0x20007F80`, outside a mini 1's RAM. The micro:bit bootloader was always made for 16 KB (micro:bit V1 has 16 KB too). | [binary] initial stack pointer: stock `0x20003C90`, Calliope `0x20003F80`, both inside 16 KB. Not measured: no mini 1 here. |
| Bundled program marked valid after a USB flash (`aee8a82`) | The program starts right after a USB flash. | Calliope's first rebuild left the settings page empty, so a fresh mini sat in the bootloader. | [binary] settings page at `0x3FC00` identical in both (`01 00 00 00 00 00 00 00 FE …`). |
| Hardening on a second DFU attempt (`9ee8582`) | The progress bar starts from zero on a retry. | Only the progress bar is affected; the transfer logic is the same Nordic SDK 8 code in both. | [source] diff touches display counters only. |
| Address stays the same (`cd74a17`) | The browser finds the bootloader under the program's address. | Nothing. Neither image sets an address, so neither adds `+1`. `CALLIOPE-NOTES.md` says the stock one increments; that holds for the 2020 mini 3 pre-release, not for this binary. | [binary] no `sd_ble_gap_address_set`/`_get` call (SVC `0x70`/`0x71`) in either image; [measured] today stock bootloader at `F6:4D:1A:E1:D1:4E`, same as the program. |
| Maximum program size (`DFU_IMAGE_MAX_SIZE_FULL`) | 144 KiB (`0x3C000 − 0x18000`); a larger start is refused. | – | [source] `dfu_types.h` unchanged by Calliope. Not read from the stock binary (it was built with another compiler). |
| Erasing large programs | 119 KB is erased in about 4.3 s before the start is confirmed (3.6 s once the connection runs at 30 ms); 75 KB in about 3 s. | With either bootloader the link drops in about a third of the transfers when the start is sent right after connecting: Windows changes the connection parameters during the erase, the mini misses the change, and the link is gone 4 s later. Same cause and about the same rate in both, so it is no difference between them. The widget now waits 2.5 s after connecting before the start. See [Link drops while a large program is erased](#link-drops-while-a-large-program-is-erased). | [measured] 2026-12-17, 37 starts with Python. |
| Entering the bootloader with buttons or Reset | Neither reads a button. The bootloader runs only on the program's DFU command or when no valid program is there. A+B+Reset is the program's pairing gesture. Reset in the bootloader returns to the program if it is still valid. | – | [binary] stock touches no GPIO; [source] Calliope `main.c`. |

### Other details

- Packet size and speed: both offer 20-byte packets at 15–30 ms connection interval; about 100 s for
  119 KB [measured stock today; Calliope 98 s for 125 KB in `9ee8582`].
- Neither checks a signature; Calliope's only moves the same unsigned service to a UUID browsers allow.
- A transfer changes only the program. To get Calliope's bootloader onto a mini 1/2, flash a Blocks,
  KI-Training, Python or MakeCode 8.2 file over USB.

### Link drops while a large program is erased

**Cause (measured):** Windows changes the connection parameters about 1 s after it connects to the
bootloader, on its own: from 15 ms interval / 9.6 s supervision timeout to the bootloader's preferred
30 ms / 4 s. A client that sends START right after connecting starts the erase before that change. The
mini misses connection events while it erases, misses the change too, and the two sides lose each
other at the change's instant; the computer reports the drop 4 s (the new supervision timeout) later,
4.9–5.3 s after START. The bootloader itself sends no update request (15 ms is already inside its
15–30 ms range).

Evidence, mini 2 "pepeg", Windows 11, Python client (bleak), program of 119 KB, 2026-12-17. Every run
read the bootloader from the service list and logged Windows' connection parameters
(`BluetoothLEDevice.GetConnectionParameters`, `ConnectionParametersChanged`).

| Bootloader | START right after connecting (0.03–0.08 s) | START after Windows' change (1.1–1.8 s) |
|---|---|---|
| Calliope (`7ee2550f`) | **8 drops in 19** (full transfers 4/10, start + erase only 4/9) | **0 in 9** |
| micro:bit (`7be5de96`) | **4 drops in 18** (full transfers 3/10, start + erase only 1/8) | **0 in 8** |

- In all 12 drops Windows never reported the change; in all 42 runs that passed it did, 0.5–1.8 s after
  connecting. Every drop came 4.93–5.26 s after START.
- Starts with and without waiting were alternated run by run, so the mini and the room were the same.
- Calliope's bootloader dropped somewhat more often (8/19 against 4/18). With these counts the
  difference may be chance; it does not change the cause, and waiting removes it for both.
- **The first LED at START (`86a9155`) is not the cause:** the micro:bit bootloader has no display code
  and drops the same way. A variant of Calliope's bootloader that lights the LED only after the erase
  (built with `Dockerfile.gcc48`, `+16` bytes) was therefore not tested on the mini.
- **The 4 s supervision timeout is not the cause either:** it only sets when the drop is noticed. A
  missed parameter change cannot be recovered with any timeout.

**Fix (in the widget):** `ble-legacy-dfu-web.ts` waits until the link to the bootloader has been up
2.5 s before it sends START (`SETTLE_MS`). That costs about 1.5 s per transfer and works with every
bootloader already on minis.

Checked in Chrome on 2026-12-18 with the widget itself (Calliope's bootloader, mini 2, 10 transfers
each, alternating the 119 KB MakeCode program and an 89 KB Blocks program):

| Widget | Drops at START | Transfers that failed for good |
|---|---|---|
| without the wait (`calliope-main` before this fix) | **9 in 18 STARTs**, each 5.1–5.4 s after START; START about 0.6 s after connecting | 1 of 10 (both resumes dropped the same way) |
| with the wait | **0 in 11 STARTs**; the widget waited 1.1–1.4 s more | 0 of 11 |

With the wait every erase took 2.8 s (89 KB) or 3.65 s (119 KB), the times at 30 ms, so Windows' change
was always done before START. The stock bootloader cannot be tested in Chrome (its service is
blocklisted).

A bootloader-side fix (for example starting the erase only once the
connection has settled) would need a new bootloader in every editor and would not help minis that
keep the micro:bit bootloader.

Repeat: `D:/tmp/1d4f/m2erase.py <hex> <runs> quick|full <label>` (env `START_DELAY=4 WAIT_PARAMS=1`
waits for the change), `alt.sh` alternates both; results in `results.jsonl` (local, not in the
repository).

## Mini 3 (nRF52833, CODAL)

Original: the micro:bit V2 bootloader, md5 `b6b60be3` (`v0.3.5`, all `v0.3.x-calliope-*` tags including
`-4`). Calliope's changes are in `calliope-edu/v3-bootloader` and reach the minis as `lib/bootloader.o`
in `codal-microbit-v2`.

| Change (commit) | What it does for users | What goes wrong without it | In which build | Evidence |
|---|---|---|---|---|
| No bonding required (`f1baacf`) | The bootloader never locks itself to one paired computer. | Only from a *paired* program does the original accept just that computer. With programs that need no pairing (MakeCode 8.2/9, Blocks, KI-Training) the original is open. | all open builds (`baa0f104`, `546aa059`, `21517b85`) | [source]; [measured] original open with unpaired programs |
| Keep the address (`d21d825`) | Browser reconnects to the same device. | Only needed because of `f1baacf` (the first open build had `+1`); the original never changes it. | all open builds except `1b4480d1`/`f24ff819` | [binary], [measured] |
| `-fcommon` (`5d144e9`) | Bootloader starts when built with a newer compiler. | Only Calliope's rebuild: mini stays dark. | all later builds | [measured] |
| Restart directly after DFU (`2bcf3f7`) | New program starts by itself. | Seen only with our May build. The original restarts by itself. | `546aa059`, `21517b85` | [measured] 2026-12-16 with the original |
| Longer connection events (`d22373c`) | Large packets on well-behaved computers. | Slower transfers; no effect on the Intel driver problem. | `21517b85` | [source] |
| Pass stray interrupts to the program (`253bc74`) | Programs with touch pins start after DFU. | Only our earlier builds hang (blank display, no Bluetooth). The original does not. | `21517b85` | [measured] 2026-12-16 |
| Goodbye before restart, no hang on cancel, refuse pairing politely (`05307e2`) | Faster reconnect; a computer with an old pairing no longer throws the mini out of DFU. | About 6 s at 100 %; DFU ends when the computer tries to pair. **Also true for the original.** | **none, never built** | [source] |
| `-fcommon` everywhere, start address from the chip (`bc95e37`) | Build hardening. | – | **none** | [source] |
| Report packet size (`cd7f48f`, reverted) | – | Widget guesses 244 bytes, then 20. | none | [source] |

No Calliope change touches the mini 3 bootloader's display.

## Recommendation

- **Mini 1/2: ship Calliope's bootloader (`open_link`, `7ee2550f`) in every editor.** It is the only
  one a browser can use for a full transfer, and in nothing we checked is it worse than the micro:bit one.
  MakeCode 9 still builds with `bbc-microbit-classic-gcc` and so ships the micro:bit bootloader; switch it
  to `calliope-mini-classic-gcc#open_link` as in 8.2.3–8.2.5, check with `hexbl.py` (`webdfu=True`), and
  retest the whole mini 1/2 program, not only the bootloader. The drop while large programs are erased
  is the same in both and is avoided by the client waiting before START (done in the widget).
- **Mini 3: keep the original (`b6b60be3`) for now.** With programs that need no pairing it does what
  browsers need [measured], and three of the Calliope fixes only repair our own earlier builds. The one
  fix that would still help in daily use (`05307e2`, a computer with an old pairing ending the DFU) is in
  no binary. Switch to a Calliope build only once `campus-open-v2` (`bc95e37`) is built and tested on
  real minis; then bring MakeCode 8.2.4/8.2.5 (`open-link-2`) in line too.

## How it was checked

- Binaries: bootloader regions extracted from the target hexes (`target-calliope-mini-classic-gcc` tags
  `v1.2.4`, `master`, `open_link`; `yotta-target-bbc-microbit-classic-gcc` `master`) and from editor
  files; disassembled with `arm-none-eabi-objdump`; SVC numbers per S110 8.0 `ble_ranges.h`
  (GAP base `0x70`).
- Measurements on 2026-12-17 on a Calliope mini 2 (J-Link OB) from Windows with a Python client (bleak):
  enter the bootloader from the program, read services and adverts, time START, a full 119 KB transfer
  and the idle timeout. Each run confirmed which bootloader it met from the service list. Another card
  used the same mini at the same time; runs whose bootloader did not match the last USB flash were
  discarded.
- Scripts and logs: `D:/tmp/bl-diff/` (local, not in the repository).

## Sources

- `calliope-edu/v1-bootloader-src` (`CALLIOPE-NOTES.md`, commits named above), `calliope-edu/v3-bootloader`
- `calliope-mini/target-calliope-mini-classic-gcc`,
  `lancaster-university/yotta-target-bbc-microbit-classic-gcc`
- `microbit-dal` `MicroBitDFUService.cpp` and Nordic SDK 8 `dfu_app_handler.c` (hand-over of the
  connection data to the bootloader)
- [Web Bluetooth blocklist](https://github.com/WebBluetoothCG/registries/blob/master/gatt_blocklist.txt)
