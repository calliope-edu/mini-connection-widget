# Bluetooth fixes in DAL and CODAL: what they fix, where they are, and why flashing often works without them

As of 2026-12-16. Research only, nothing was changed or flashed for it.

How sure each statement is:

- **[binary]** read from the built bootloader or hex file, or from the hosted editor
- **[measured]** seen on hardware, with a log or note from the time
- **[source]** follows from the source code, not tried on a device
- **[assumed]** plausible, not checked

## Short version

1. **No published editor ships the repaired mini 3 bootloader.** Blocks, Python, KI-Training (live and
   dev) and MakeCode 8.1 (live and beta) all carry the original micro:bit bootloader of 2021, md5
   `b6b60be3`. The repaired one is only in MakeCode 8.2 and in the `open-link-v2` branches. It was taken
   out on purpose on 2026-07-06 in favour of the "hardware-tested" one. [binary]
2. **The changing hardware address was our own side effect on the mini 3.** The original bootloader does
   not change the address. The change came in when we switched off the bonding requirement (May 2026) and
   went out again eight days later. [binary, measured] The notes that blame the original bootloader
   (`DFU-SPEEDUP.md`, several commit messages) are wrong on this point.
3. **The fixes that matter most day to day are in the program, not in the bootloader:** open link, no
   whitelist. Without them a mini is invisible after every USB flash or asks for a pairing. MakeCode 8.1
   still builds programs without them. Blocks, Python (BLE variant), KI-Training and MakeCode 9 have them.
4. **KI-Training dev and live do not differ in the Bluetooth part.** The programs are the same files, and
   the code for connecting and flashing over Bluetooth is the same in effect. So library 1.0.3 is an
   unlikely cause for "USB works, Bluetooth does not". See [The current case](#the-current-case-ki-training).

## How a program gets onto the mini over Bluetooth

| Way | What happens | What it needs |
|---|---|---|
| **Partial flash** | The running program replaces only the part the user wrote. No bootloader, no restart into "DfuTarg", no new address. | Same runtime on the mini and in the file (equal hash). MakeCode and MicroPython only. |
| **Full flash (DFU)** | The program restarts the mini into the **bootloader**. The browser reconnects to it and sends the whole program. | A program that lets the browser in, a bootloader the browser can reach again, a stable link for 1–2 minutes. |
| **USB** | Writes everything in the file, including the bootloader. | A cable. |

Two consequences explain most of the confusion:

- **Bluetooth never replaces the bootloader.** The bootloader on a mini is the one from its last *USB*
  flash; the program is from the last flash of any kind. Two minis "with the same program" can therefore
  behave differently.
- **Native apps and browsers look for the bootloader differently.** iOS and Android search for the name
  "DfuTarg" and take whatever address answers. Web Bluetooth keeps the address the user picked, and a new
  address is a different device for it.

## The changes, mini 3 (CODAL)

### In the program: `calliope-edu/codal-microbit-v2`

| Change | Commit / ref | Helps with | Without it |
|---|---|---|---|
| Open link: `OPEN=1` or `security_level: OPEN_LINK`, so the DFU entry is `8EC90003` instead of `8EC90004` | `2d49da6`, `7f3ef7b`; usually set in the app's own `codal.json` / `pxt.json` | Connect and flash without pairing | "Insufficient Authentication" when the flash starts, or a Windows pairing dialog with a number [measured] |
| `whitelist: 0` | app config | The mini is visible all the time | A mini without a stored pairing does not advertise at all. It is missing from the browser's list until A+B+Reset. [measured] |
| Sound output locks only its own interrupt instead of all of them | first try `1cc4928`, `9c469f3` (tags `v0.3.2_ble_fix1/2`); final form `44ba4d2`, in `v0.3.5-calliope-2` and later | Sound and Bluetooth at the same time | Link drops or panic 070 while sound plays [source] |
| Tick after pairing shown for 2 s instead of 15 s | `c0000db` | Ready again sooner | Mini seems to hang after pairing |
| Name "Calliope mini [xxxxx]", model "Calliope mini" | `0dd6d1f`, `accf3e1` | The right mini can be found in the list | Shown without its name, or as "BBC micro:bit" |
| Freely configurable advertising, visible without a pairing | `f3119e2`, `51b94d3`, `e366a1e` (`public_ble_services`) | Blocks as its own Bluetooth service | Only needed for the old Blocks line on v0.2.40 |

Related, in other repositories: `blocks-runtime` carries `patches/nrf52-touch-sd-safe.patch` (panic 070
when pins are touched during a Bluetooth link). In `micropython-calliope-mini-v3` the BLE-on variant
`5715edf` wrote files in a way the Bluetooth stack forbids (panic 071, dark display); that is why Python
comes in two files, with BLE and with radio.

`v0.3.5-calliope-4` (MakeCode 9), `calliope_experimental` and `calliope_universal` contain **no**
Bluetooth or bootloader change.

### In the bootloader: `calliope-edu/v3-bootloader`

The bootloader reaches the minis as a finished binary, `lib/bootloader.o` in `codal-microbit-v2`.

| Change | Commit | Helps with | Without it | Binary that has it |
|---|---|---|---|---|
| No bonding required | `f1baacf` | Never closes itself to one paired computer | If the mini entered DFU from a *paired* program, only that computer may connect [source]. Without a stored pairing the original is open too [measured]. | all "open" builds |
| Keep the address (remove `+1`) | `d21d825` | Browser finds the bootloader again | Only needed because of `f1baacf`: "Could not reconnect to bootloader after 7 attempts" | all except the first open build |
| `-fcommon` | `5d144e9` | Bootloader starts when built with a newer compiler | Mini stays dark until the next USB flash (`edc784a`, reverted in `4c4f3aa`) [measured] | all later ones |
| Restart directly after DFU | `2bcf3f7` | New program starts by itself | Stuck at 100 %, Reset needed [measured on the May build; not recorded for the original] | open-link-1, open-link-2 |
| Longer connection events | `d22373c` | Large packets on well-behaved computers | Slower, more often interrupted. Does not cure the Intel driver problem below. | open-link-2 |
| Pass stray interrupts to the program | `253bc74` | Program with touch pins starts after DFU | Transfer succeeds, then blank display, Reset has no effect, no Bluetooth [measured] | open-link-2 |
| Say goodbye before the restart, no hang on cancel, refuse pairing politely | `05307e2` | Faster reconnect; phones or PCs with an old pairing no longer throw the mini out of DFU | About 6 s wait at 100 %; DFU ends when the computer tries to pair [source] | **none, never built** |
| `-fcommon` in all makefiles, start address read from the chip | `bc95e37` | Build hardening | – | **none** |
| Report the packet size (`MTU_GET`) | `cd7f48f`, reverted `c6bad3a` | – | The widget has to guess: tries 244 bytes, then 20 | none |

### Which bootloader is in which build

| md5 of the bootloader | Changes the address? | Where |
|---|---|---|
| `6cac8cc3` (2020-04-16) | yes, +1 | micro:bit pre-release, one week only |
| `3a85bfb2`, `b5815570`, **`b6b60be3`** ("original", 2021) | **no** | `v0.3.5`, all `v0.3.x-calliope-*` including `-4`, `tested-bootloader` |
| `1b4480d1` (`edc784a`) and `f24ff819` (`prog-A-newbootloader.hex`) | **yes, +1** | our first open builds, May 2026; in no editor build |
| `baa0f104` (campus-open-1) | no | May 2026 Campus builds |
| `546aa059` (open-link-1) | no | MakeCode 8.2.2 / 8.2.3 |
| `21517b85` (open-link-2) | no | MakeCode 8.2.4 / 8.2.5, branches `open-link-v2` |

The proof for the address: of the 265 mini 3 images in the workspace only `prog-A-newbootloader.hex` has the +1
instruction; the original does not even contain the call that sets an address. Windows still remembers the
consequence: a "DfuTarg" whose address ends in `B7`, last seen 2026-06-07, while the program on that mini
used `B6`. The notes of that day say that exactly this file was being tested.

## The changes, mini 1 and 2 (DAL)

### Bootloader: `v1-bootloader-src`

It reaches programs through the build target `target-calliope-mini-classic-gcc`: `v1.2.4` has the
original, `open_link` (`v1.2.7`) the repaired one.

| Change | Commit | Helps with | Without it |
|---|---|---|---|
| DFU service moved to `e95d1530` | `d429280` | Browsers may use it at all | Chrome blocks the original service `00001530`. **Full flash from a browser is impossible**, however good the link. |
| Clean restart before DFU | `d429280` | Bootloader starts reliably from a running program | Crash right after the switch to DFU |
| Open advertising, ignore the stored pairing | `d429280` | Browser can connect | Bootloader answers only the paired device |
| Memory layout for 16 KB | `ea82e53` | mini 1 | No Bluetooth in the bootloader on a mini 1 |
| Mark the bundled program as valid | `aee8a82` | Start after a USB flash | Fresh mini sits in DFU mode instead of running the program |
| Hardening of the DFU start, progress bar | `9ee8582`, `ea82e53` | Second attempt after a break | Counters from the first attempt disturb the second |
| Keep the address | `cd74a17` | – | Documents the state rather than changing it: the +1 was already commented out, and the original binary has no such call either. [binary] |

Flashing only the bootloader file over USB erases the program, so it always has to be one combined file.

### Runtime: `microbit-dal`, `microbit`

| Change | Commit | Helps with |
|---|---|---|
| Name and model "Calliope mini" again | `8fec54b`, `161c87d` | Found in the list; the new base had brought back "BBC micro:bit" |
| Bluetooth off on the 16 KB mini 1 unless forced | `424f89a`, `161c87d` | No out-of-memory crash. The other side of it: a mini 1 **is not visible** with such a program. |
| Extra 16 KB of the mini 2 used as heap | `424f89a` | Room for Bluetooth and program together |
| Shorter pairing animation | `ec1cda9`, `161c87d` | Pairing mode is ready sooner |

`mbed-classic` (`38247eb`, `f263336`) changes touch and analog pins only, nothing for Bluetooth.

## What the editors ship today

| Editor | Connect without pairing | mini 3 bootloader | mini 1/2 bootloader | Partial flash |
|---|---|---|---|---|
| MakeCode live (8.1.15) and beta (8.1.18) | **no**: pairing, invisible until A+B+Reset | original | original, unusable from a browser | yes |
| MakeCode 8.2.4 / 8.2.5 | yes | **repaired** | **repaired** | yes |
| MakeCode 9 (`v9.1.2`) | yes | original | original, unusable from a browser | yes |
| Blocks (live and dev) | yes | original | **repaired** | no |
| Python, BLE variant | yes | original | **repaired** (but no BLE in the mini 1/2 program) | yes, Python to Python |
| Python, radio variant | only after A+B+Reset | original | – | yes, Python to Python |
| KI-Training, ML data program (live and dev) | yes | original | **repaired** | no |
| KI-Training, older data collection program | yes | original | original | no |

Blocks, Python and KI-Training rows: hex files on the `build-live` / `build-dev` branches. MakeCode
live/beta: the hosted `target.js`. MakeCode 8.2 and 9: the tags in `pxt-calliope`. In Campus, flashing over
Bluetooth is switched off for normal users; a Bluetooth connection there is for data only.

## Why it often works without the fixes

**Partial flash.** The bootloader is not involved, so none of its faults can show. It works from one
MakeCode program to the next as long as version and C++ extensions are the same, and from Python to Python.

**Full flash.** The original bootloader keeps its address and accepts unpaired senders as long as no
pairing is stored in it. So an *open* program plus the original bootloader is a working combination, also
from the browser. This was measured (configuration A in `ble-test/FINDINGS.md`). What remains is chance:

- Does the new program use touch pins early? Then it can hang after the transfer.
- Does the computer handle large packets? On this PC (Intel adapter) only 20-byte packets get through,
  whatever the bootloader [measured 2026-06-08]. The widget first tries 244, loses the link, reconnects and
  goes on with 20. That costs 6–10 s and is one more chance to fail. It remembers the result for a week.
- Is the radio link stable for 1–2 minutes?

**Between editors.** The runtime differs, so partial flash drops out and it is always a full flash. Then
the **old** program decides whether the browser gets in, and the bootloader from the last USB flash decides
whether it finds its way back:

| Program on the mini (mini 3) | Flash something else over Bluetooth from the browser |
|---|---|
| Blocks, Python BLE, KI-Training, MakeCode 9, MakeCode 8.2 | Works without preparation |
| MakeCode 8.1, never paired with this computer | Invisible; after A+B+Reset visible, but DFU needs the pairing |
| MakeCode 8.1, paired | Works with **this** computer. The original bootloader then shuts everyone else out. [source] |
| MakeCode 8.1 over a repaired bootloader | Probably fails: the program hands its pairing to a bootloader that no longer takes it [source] |
| Python radio, or any program without Bluetooth | Only after A+B+Reset |

On a mini 1/2 a full flash from the browser works only if the last USB flash came from Blocks, Python,
KI-Training (ML data program) or MakeCode 8.2. After MakeCode 8.1 or 9 over USB it cannot work.

**Native apps** hide several faults: they search by name, are allowed to use the old DFU service, and
handle the pairing themselves.

## Pairing with Windows

A pairing is a key stored on **both** sides. Problems come from one side losing it:

| Situation | Effect |
|---|---|
| Full USB flash | The mini forgets its pairings, Windows does not. Windows then insists on a key the mini no longer knows; the connection drops. The micro:bit documentation says to remove the device in Windows and pair again. |
| USB flash of changed pages only (the widget's normal case) | The page with the pairings is not part of the file and stays. The mini may keep an old pairing. [source] |
| Removed in Windows, still on the mini | A program with whitelist advertises, but answers only the old key. The mini has to be put into pairing mode (A+B+Reset). [source] |
| Open program, old pairing still in Windows | Windows tries to encrypt, the mini refuses [source]. Remove it in Windows. |
| No pairing at all, but Windows starts one by itself during DFU (seen after several oversized packets) | The bootloader refuses; "X" on the display, Reset needed [measured] |

With open programs no pairing is needed or made.

**A second memory besides the pairing:** Windows keeps a list of the services each address offers. Once the
link is up, Chrome lets Windows answer from that list [source: Chromium]. After a change of program, the
address is the same but the services are not, so an old list can hide a service that is there. This has been
seen with a Python script in June 2026; for Chrome it is [assumed]. Switching Bluetooth in
Windows off and on is the simple thing to try.

### On this PC

Read-only check, 2026-12-16, 14:30–14:40:

- Windows has **no pairing** with a Calliope mini any more. Two unpaired traces are left, the "DfuTarg" from
  June and one Calliope mini. Unpaired entries hold no key.
- That Calliope mini had a **Bluetooth connection at 14:27 the same day**, without a pairing. So the PC, the
  adapter and that mini can connect.
- A few minutes later the mini 3 on the USB cable was **not advertising** (two scans, 15 s and 25 s), had no
  Bluetooth connection, and sent nothing over USB in 6 s. The ML data program would send 50 values a second
  and advertise all the time. So at that moment another program was on it, one without visible Bluetooth.

This makes a leftover Windows pairing an unlikely cause. It does not rule out an old service list.

## The current case: KI-Training

Compared: live (`calliope-v1.1.0`, widget v0.3.0, library 1.0.0-beta.1) with dev (`41134a9`, widget
`73547e9`, library 1.0.3 from our fork).

- Same program files in both, with the original bootloader on the mini 3.
- `ble-dfu-web.ts`, `ble-flash-web.ts` and `ble-legacy-dfu-web.ts` are unchanged; in `ble.ts` only a comment
  changed. The Bluetooth changes in the library concern Android, iOS and log texts, not the browser.
- Two later commits are not in dev yet: `a9b4889` (files for mini 1/2 and mini 3 in one failed over
  Bluetooth) and `86b9358` (the console names the reason when Bluetooth falls back to USB). The first matters
  when the trainer does not know which mini it is.

Candidates, most likely first:

1. **The program on the mini does not advertise Bluetooth** (MakeCode 8.1 without a pairing, Python radio).
   The browser's list then stays empty. This fits what the mini on this PC was doing.
2. **The full flash breaks off**, through packet size, radio or a program that does not start. Then
   connecting works and only the transfer fails.
3. **Windows answers from an old service list** [assumed]. The mini connects, but the trainer reports a
   missing service. Goes away when Bluetooth is switched off and on.
4. Leftover pairing: unlikely, see above.
5. Library 1.0.3: unlikely, see above.

### Test that decides it

Same mini 3, same Chrome, about five minutes:

1. Put the data collection program on the mini over USB on `ki-training-dev.calliope.cc`, so that a program
   with open Bluetooth is on it. Unplug the cable, power it by battery.
2. Connect over Bluetooth on `ki-training.calliope.cc` (live). Then disconnect there and close the tab.
3. The same on `ki-training-dev.calliope.cc`.

| Result | Meaning |
|---|---|
| Both work | Connecting is fine. It was the program on the mini before (candidate 1) or the transfer (2). |
| Live works, dev does not | The comparison above missed something. Look in dev. |
| Neither works, mini is in the list | Mini or PC. Switch Bluetooth in Windows off and on (candidate 3), then try another computer or a phone. |
| Mini is not in the list | It does not advertise. Candidate 1. |

**Result: open.** The test has not been done yet.

## Recommendation

1. **Decide on one mini 3 bootloader.** Today the fixes exist but do not reach anyone. The candidate is
   `campus-open-v2` (`bc95e37`), the only state with all fixes; it has to be built and tested first. Two of
   the faults it removes show in daily use: hanging after the transfer, and being thrown out when a computer
   tries to pair. The earlier step back was made because the original was the tested one, not because of a
   known fault in the new one.
2. **Move MakeCode to open link everywhere.** MakeCode 9 has it for the program but uses the original
   mini 1/2 bootloader; with the build target `open_link` browsers could flash those minis too.
3. Until then, when Bluetooth does not work: flash once over USB from Blocks or KI-Training, remove old
   Calliope entries in Windows, and for MakeCode 8.1 programs press A+B+Reset first.

## Sources

- Repositories under `calliope-dev/firmware` and `calliope-dev/editors`; commits as named above
- Earlier measurements: `calliope-dev/tools/calliope-flash-test` (`ble-test/FINDINGS.md`,
  `flash-test/DFU-SPEEDUP.md`) and `tools/_research/_degradation-trace-2026-06-06.md`
- [Web Bluetooth blocklist](https://github.com/WebBluetoothCG/registries/blob/master/gatt_blocklist.txt)
- [Chromium, service discovery on Windows](https://github.com/chromium/chromium/blob/main/device/bluetooth/bluetooth_gatt_discoverer_winrt.cc)
- [Microsoft, BluetoothCacheMode](https://learn.microsoft.com/en-us/uwp/api/windows.devices.bluetooth.bluetoothcachemode)
- [micro:bit, Bluetooth pairing](https://makecode.microbit.org/v0/reference/bluetooth/bluetooth-pairing)
