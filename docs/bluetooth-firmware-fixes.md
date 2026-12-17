# Bluetooth fixes in DAL and CODAL: what they fix, where they are, and why flashing often works without them

As of 2026-12-16. Research in the repositories, then measurements on a real mini 3 with this PC's
Chrome and the widget's own code (see [Measured on a real mini 3](#measured-on-a-real-mini-3)).

Since then, `calliope-main` has fixed three of the widget faults described here: the partial flash sends only
the program (#32), no longer reports success on a stale layout table (#33), and finds the mini again after
its restart into pairing mode (#34). The measurements below were taken before those changes.

How sure each statement is:

- **[binary]** read from the built bootloader or hex file, or from the hosted editor
- **[measured]** seen on hardware, with a log or note from the time
- **[source]** follows from the source code, not tried on a device
- **[assumed]** plausible, not checked

## Short version

0. **Why nothing flashed over Bluetooth on this PC, with any widget version** [measured]: the mini ran a
   program from makecode.calliope.cc (MakeCode 8.1.15). Such a program only lets a *paired* computer start
   a transfer, and Windows on this PC could not pair any more: every pairing attempt ended at once with
   "operation already in progress", which Chrome reports as `Connection already in progress.`. With a
   program that needs no pairing (Blocks, KI-Training, MakeCode 9 from `/alpha`) every transfer worked on
   the same PC, mini and Chrome. The open-link change for MakeCode was made in June, but only on the 8.2
   and 9 lines; makecode.calliope.cc still serves 8.1, which never got it.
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
   the code for connecting and flashing over Bluetooth is the same in effect. Library 1.0.3 is not the
   cause: widget v0.3.0 (library 1.0.0-beta.1) failed the same way on the same mini.
5. **Two faults in the widget showed up on the way** [measured]: a partial flash can report success
   without changing the program (stale layout table), and the partial flash of a MakeCode 9 program
   sends 180 KB instead of a few KB, so it takes longer than a full flash. See
   [Faults found in the widget](#faults-found-in-the-widget). Both are fixed on `calliope-main` since
   (#33, #32).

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
| Pass stray interrupts to the program | `253bc74` | Program with touch pins starts after DFU | With our earlier builds: transfer succeeds, then blank display, Reset has no effect, no Bluetooth [measured]. The original does not show it [measured 2026-12-16] | open-link-2 |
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
| MakeCode live (8.1.15) and beta (8.1.18) | **no**: pairing, invisible until A+B+Reset [measured] | original | original, unusable from a browser | yes |
| MakeCode 8.2.4 / 8.2.5 | yes | **repaired** | **repaired** | yes |
| MakeCode 9 (`v9.1.2`, makecode.calliope.cc/alpha) | yes [measured] | original | original, unusable from a browser | yes, but it sends 180 KB [measured] |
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
It can also *seem* to work when it did nothing: see [Faults found in the widget](#faults-found-in-the-widget).

**Full flash.** The original bootloader keeps its address and accepts unpaired senders as long as no
pairing is stored in it. So an *open* program plus the original bootloader is a working combination, also
from the browser. This was measured (configuration A in `ble-test/FINDINGS.md`). What remains is chance:

- With our own earlier bootloader builds: does the new program use touch pins early? Then it can hang after
  the transfer. The original bootloader does not (measured 2026-12-16).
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

Read-only check, then the measurements below, 2026-12-16:

- Windows holds **no pairing** with a Calliope mini. The system log shows the history: the mini was paired
  on 2026-12-14 at 12:17 and removed a minute later ("link key removed"). On 2026-12-15 at 17:53 Windows
  refused an incoming authentication request from the same mini.
- Since then **every pairing with that mini fails at once** with `OperationAlreadyInProgress`, without a
  prompt and without a number on the mini. Tried from Python (WinRT) and through Chrome, also after
  switching Bluetooth off and on. The Windows pairing service (`DeviceAssociationService`) did not stop when
  asked to; its two per-user helpers did. So a pairing operation is stuck inside Windows; a restart of the
  PC is the likely cure. Not tried yet.
- Chromium explains the message: when a characteristic answers "insufficient authentication", Chrome starts
  a pairing ([Web Bluetooth pairing on demand](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/content/browser/bluetooth/web_bluetooth_pairing_manager_impl.cc)).
  Windows' `OperationAlreadyInProgress` becomes `ERROR_INPROGRESS` there, and that reaches the page as
  `Connection already in progress.`
  ([bluetooth_pairing_winrt.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/device/bluetooth/bluetooth_pairing_winrt.cc)).
  The same code notes that a pairing completed on the wrong thread can hang the Device Association Service
  for all Bluetooth pairings system-wide.

## Measured on a real mini 3

Mini 3 (board 9906, original bootloader `b6b60be3`), Chrome 159 on this PC (Intel adapter), the widget's
code built from `calliope-main`, from PR #31 and from `v0.3.0`, run in a real Chrome whose device chooser
was answered by a script. Programs: Blocks (`build-live`), KI-Training's ML data program (`build-live`),
the owner's MakeCode 8.1 program (read from the mini before the tests), and two programs made on
makecode.calliope.cc/alpha (MakeCode 9.1.2, `v0.3.5-calliope-4`). Before the first test the whole flash was
read out and kept.

### The program on the mini decides

| Program on the mini | Visible without pairing mode | Partial flash char `e97d3b10` | DFU entry |
|---|---|---|---|
| MakeCode 8.1 (makecode.calliope.cc) | **no** (only after three resets / A+B+Reset) | "Insufficient Authentication" | `8EC90004`, "Insufficient Authentication" |
| MakeCode 9 (`/alpha`) | yes | open, layout table present | `8EC90003`, open |
| Blocks | yes | open, no layout table of its own | `8EC90003`, open |
| ML data program (KI-Training) | yes | open, no layout table of its own | `8EC90003`, open |

With the MakeCode 8.1 program, the widget's full flash ends after 0.2 s with
`buttonless startNotifications failed: Connection already in progress.`, the same with widget v0.3.0,
`calliope-main` and PR #31. That is the message the owner and the agent of card K2848 saw.

### Transfers that worked (no pairing anywhere)

All in real Chrome with the widget, Bluetooth only:

| From → to | Way | Time | Note |
|---|---|---|---|
| Blocks → ML data program | full flash | 99 s | 244-byte packets drop the link, the widget steps down to 20 bytes (this PC) |
| ML data program → Blocks | full flash | 88 s | first two reconnects to the bootloader fail, third holds |
| MakeCode 9 A → MakeCode 9 B | partial flash | 164 s | correct: the mini then reports B's hash |
| MakeCode 9 → Blocks | full flash | 83 s | |
| Blocks → ML data program | full flash | 72 s | |
| ML data program (from USB) → MakeCode program | full flash | 138 s | only with PR #31; `calliope-main` gives up ("no DFU service") |

The original bootloader keeps the address; the widget always found it again on the same device handle.
After every full flash the new program started by itself and the widget reconnected.

### Transfers that reported success and changed nothing

| From → to | What happened |
|---|---|
| Blocks (flashed over Bluetooth onto MakeCode 9) → MakeCode 9 | partial flash "done", the mini still runs Blocks |
| ML data program (flashed over Bluetooth onto MakeCode 9) → MakeCode 9 | partial flash "done", the mini still runs the ML data program |

See the next section for why.

## Faults found in the widget

1. **A stale layout table makes a partial flash a silent no-op.** A full flash over Bluetooth only rewrites
   as much flash as the new program needs. The layout table of an earlier MakeCode program stays behind it.
   CODAL's `MicroBitMemoryMap::findHashes()` searches every page from the end of the *running* program up to
   the scratch page for that table, so Blocks or the ML data program then report the earlier MakeCode
   program's runtime hash. The widget compares only that hash, finds it equal, and writes the MakeCode part
   into flash the running program never uses. Measured twice above. Through USB the table is erased with the
   rest, which is why the ML data program put on by USB reports no table at all. The widget's guard for this
   (`programType === 'blocks'`) needs the Blocks probe to have run and does not cover the ML data program or
   anything else. A cheap check: the device reports the end of its runtime region (`0x3dd04` for Blocks,
   `0x3af3c` for the ML data program, `0x45e84` for MakeCode 9); the hex's own layout table has the end it
   expects. *Fixed since by #33.*
2. **The partial flash of a MakeCode 9 program sends the whole MakeCode region.** The mini reports that
   region as `0x46000–0x73000` (180 KB), and the widget streams all of it, padded with `0xFF`, although the
   program is about 3.7 KB. 134–164 s instead of a few seconds, slower than a full flash. *Fixed since by
   #32.*
3. **Programs that need a pairing get no clear message.** The error is "Connection already in progress.",
   then the USB prompt. PR #31 improves the log line, not what the user sees.
4. Fixed by PR #31, confirmed here: the ML data program put on over USB has no layout table, and
   `calliope-main` then misses the full flash. With PR #31 the full flash ran through.
5. **The mini 1/2 full flash (legacy DFU) stalled at a random point.** Chrome on Windows sometimes
   delivers the bootloader's packet-receipt notification *before* it resolves the write of the batch's last
   packet (measured: about once per 75 KB transfer). The widget handed a notification only to a waiter
   already registered, so that one was dropped; the widget then waited 20 s for a notification that had
   come already, the bootloader for the next batch, the link stayed up: "Timed out waiting for
   packet-receipt notification" at 45 % and 81 % (2026-12-17). Besides, the RECEIVE_FIRMWARE response
   carried a 20 s timer from before the stream, so every transfer over 20 s would have failed at the end.
   The widget now keeps the highest byte count the bootloader reported, and on a 4 s stall asks it for its
   count (REPORT_RECEIVED_IMAGE_SIZE, opcode 7) and resends from there; a packet lost mid-batch still fails
   VALIDATE (CRC). With it 11 of 11 transfers on a mini 2 finished (75 KB and 119 KB). The drop about 5 s
   after START_DFU on the shipped Calliope bootloader (2 of 5 attempts) is the bootloader's flash timeout
   during the erase, not this.

## Focus: MakeCode 9 only

What is still wrong when every MakeCode program comes from pxt-calliope v9 (`v9.1.2`, codal
`v0.3.5-calliope-4`, served on makecode.calliope.cc/alpha). "Bug or by design" says whether it is a fault
at all.

| # | Issue | Where the fix goes | Bug or by design |
|---|---|---|---|
| 1 | Not what users get: live is 8.1 | release | release question |
| 2 | Partial flash reports success, program unchanged | widget (or Blocks/ML builds) | bug, fixed since by #33 |
| 3 | Partial flash sends 180 KB | widget | cost of a deliberate choice, fixed since by #32 |
| 4 | ML data program from USB → MakeCode 9 ends at the USB prompt | widget, PR #31 | bug, fixed in the PR |
| 5 | Program with touch pins can hang after a full flash | – | not reproduced with v9: belongs to our own bootloader builds |
| 6 | Mini 1/2: no Bluetooth flash from the browser at all | v9 mini 1/2 build, bootloader, widget | bug [measured on a mini 2] |
| 7 | 244-byte packets drop the link on some PCs | widget handles it | by design |
| 8 | Invisible or no Bluetooth flash with some project settings | – | by design |

**1. Not what users get.** MakeCode 9 programs behave correctly: visible without pairing mode, partial
flash and DFU entry open (`8EC90003`) [measured]. But makecode.calliope.cc serves 8.1.15, whose programs need
a pairing. *Show:* flash one program from live and one from `/alpha` over USB, then open the browser's
Bluetooth list: only the second appears. *Fix:* make v9 live (or bring the open link to 8.1). Not a fault of
v9 itself.

**2. Partial flash reports success, program unchanged.** Happens when, before it, a program without a
layout table of its own (Blocks, the ML data program) was put over a MakeCode program *by Bluetooth*: the
old MakeCode table stays in flash and matches the new file. Pure MakeCode 9 → MakeCode 9 is not affected,
nor is anything after a USB flash. *Show (measured):* MakeCode 9 A over USB; Blocks over Bluetooth; MakeCode
9 B over Bluetooth. The widget says done, the mini still runs Blocks (its Blocks service is still there, the
display does not show B). *Fix:* in the widget, compare the end of the runtime region the mini reports with
the end in the file's layout table and take the full flash when they differ; or give the Blocks and ML
builds a layout table of their own (`addlayouttable.py`), so their hash never matches a MakeCode file. The
widget check covers every program, the firmware route only the builds we control.

**3. Partial flash sends 180 KB.** v9 sets `flashUsableEnd` to `0x73000`, the mini reports the MakeCode
region as `0x46000–0x73000`, and the widget writes all of it, `0xFF` after the program's last byte. A
3.7 KB program took 134–164 s; a full flash took 72–99 s [measured]. *Show:* MakeCode 9 A → B over Bluetooth,
time it. *Fix:* stop after the last 64-byte block that holds program data. *By design in part:* the code
comment says this matches the upstream library, and overwriting the rest leaves no remains of a longer
earlier program. Whether stopping early is safe has to be checked on a mini (the runtime finds its end by
marker, so remains after it should not matter) [assumed]. Today the cost is that the fast path is the slow
one.

**4. ML data program from USB → MakeCode 9.** The ML data program has no layout table; `calliope-main`
treats that as a stale view, reconnects and then misses the DFU service: USB prompt. *Show (measured with a
MakeCode 8.1 file; v9 takes the same path, the check fails before the file matters):* put the ML data
program on over USB, flash a MakeCode 9 program over Bluetooth. *Fix:* PR #31 (open), confirmed on the
real mini: full flash in 138 s.

**5. Program with touch pins after a full flash: not an issue for v9.** The hang (blank display, Reset does
nothing, no Bluetooth until a USB flash) was root-caused in July on our own bootloader builds and fixed there
by `253bc74`. The original bootloader that v9 ships did **not** show it [measured 2026-12-16, two runs, see
[Repro steps for #5](#repro-steps-for-5)]: the MakeCode 9 program with touch pins, resistive and
capacitive, started after the full flash and kept running. This fits the micro:bit V2, which has shipped the
same bootloader with a capacitive logo for years. It only matters again if we ship one of our own builds
without `253bc74`.

**6. Mini 1/2: no Bluetooth flash from the browser.** v9 builds the mini 1/2 part with the micro:bit target
(`bbc-microbit-classic-gcc`, lancaster). Measured on a mini 2 (J-Link, 2026-12-16), see
[Repro steps for #6](#repro-steps-for-6). Three separate faults stack up:

- **The bootloader.** A USB flash from v9 puts the stock micro:bit bootloader on the mini. It offers DFU only
  under `00001530`, which browsers block (the widget gives up after 7 reconnects, USB prompt), and its
  progress display is drawn for the micro:bit's LED wiring, so a Calliope shows random LEDs. Calliope's
  bootloader (`e95d1530`, 5×5 progress bar) comes only with Blocks, KI-Training or MakeCode 8.2 files.
- **The size.** Even with Calliope's bootloader, the v9 mini 1/2 program (119 KB) does not go through: the
  link drops about 5 s after the start command, while the bootloader erases flash, in Chrome and from Python
  alike. The KI-Training program (75 KB) passes the same step. Blocks is 89 KB, MicroPython 133 KB. Likely
  the erase blocks the radio longer than the link may stay silent [assumed]. So a different build target
  alone will not make v9 work on a mini 2.
- **The partial flash.** MakeCode 9 → MakeCode 9 on the mini 2: the runtime hash matches, the mini restarts
  into pairing mode, and then the widget does not reach the partial-flash service (twice), so it falls
  back to the full flash and the first fault. Cause not found.

The widget adds two faults of its own here: after a drop in the middle of a mini 1/2 DFU, its resume takes the
mini 3 path ("no DFU service"); and a mini sitting in the bootloader (`DfuTarg`) is not offered in the
browser's device list, so the user can only recover over USB.

**7. 244-byte packets.** The widget starts the full flash with 244-byte packets; on this PC (Intel adapter)
the link drops, it reconnects and uses 20 bytes, and remembers that for a week. Costs 6–10 s once. By design;
the bootloader cannot report its packet size (`MTU_GET` was reverted).

**8. By design, not faults:** a v9 project with the setting "Pairing mode always required to transfer
programs via Bluetooth" switches Bluetooth off in the program, so the mini is visible only after A+B+Reset.
The radio extension does the same (`bluetooth.enabled: 0`), because radio and Bluetooth exclude each other.
Partial flash restarts the mini into pairing mode for the transfer; that is how the protocol works. In
Campus, flashing over Bluetooth is off for normal users on purpose.

### Repro steps for #5

What was done on 2026-12-16 on a mini 3 (board 9906, original bootloader `b6b60be3`), Chrome 159 on Windows.
A Blocks program sits in between because it has no layout table: the transfer then has to be a full flash
through the bootloader, which is the path the hang was about. Partial flash never runs the bootloader.

1. On makecode.calliope.cc/alpha, new project, switch to JavaScript and enter:

   ```ts
   pins.touchSetMode(TouchTarget.P0, TouchTargetMode.Capacitive)
   pins.touchSetMode(TouchTarget.P1, TouchTargetMode.Capacitive)
   input.onPinPressed(TouchPin.P0, function () { basic.showString("T") })
   input.onPinPressed(TouchPin.P1, function () { basic.showString("U") })
   basic.showIcon(IconNames.Heart)
   basic.forever(function () {
       serial.writeLine("alive " + input.runningTime() + " " + input.pinIsPressed(TouchPin.P0))
       basic.pause(500)
   })
   ```

   Download the hex. (For the resistive variant leave out the two `touchSetMode` lines.)
2. Baseline: copy the hex to the MINI drive over USB. Expected: heart, and a serial monitor (115200 baud)
   shows `alive …` twice a second.
3. Copy a Blocks hex (`build-live`, `blocks.hex`) to the MINI drive over USB. This erases the MakeCode
   program and its layout table. The serial monitor goes quiet.
4. Unplug the USB cable or leave it in; it does not matter for the radio. Open a host with Bluetooth
   flashing switched on (Campus with `?debug=1`, or the widget harness), connect over Bluetooth, choose
   `Calliope mini [xxxxx]`.
5. Transfer the hex from step 1. With `calliope-main` this stops at the USB prompt (#4); use PR #31. The log
   shows the partial flash failing for want of a layout table, then `Flashing via BLE-DFU`, the bootloader
   reconnect, the chunks, `BLE-DFU flash finished`.
6. Check within 10 s of the end: does the heart show, does `alive …` come over serial, is the mini
   visible in a Bluetooth scan, does the widget reconnect?

Result: yes to all four, for both variants (full flash 105–109 s). A hang would show as a blank display,
no serial output, no advertising, and Reset not helping; recovery then is a USB flash.

Scripted version used here (in `D:/tmp/ble-research`): `chrome/mc9hex.mjs` makes the hex on `/alpha`,
`chrome/run.mjs pr31 <log> <hex>` drives the widget in a real Chrome and answers the device chooser,
`work/alive.py` reads the serial port, `work/scan.py` scans.

### Repro steps for #6

Run on 2026-12-16 on a Calliope mini 2 (J-Link OB, drive `MINI`), Chrome 159 on Windows, widget from PR #31.
A Calliope mini 2 is a mini 1/2 for the widget; it asks once whether it is a mini 1 or 2 (answer: 2).

**A. Stock bootloader (the v9 case)**

1. Without a mini, check the file: download any project from makecode.calliope.cc/alpha. Its mini 1/2 part
   (Universal Hex section `0x9900`) carries a bootloader with the stock DFU service
   `00001530-1212-efde-1523-785feabcd123`; `D:/tmp/ble-research/work/hexbl.py <hex>` prints
   `stockUUID=True webdfu=False`. A Blocks or KI-Training hex prints `webdfu=True`.
2. Copy the file to the mini 2 over USB. The program runs, is visible over Bluetooth without pairing mode,
   and offers `e95d93b0` (DFU control) and `e97dd91d` (partial flash). Measured.
3. In a host with Bluetooth flashing on (Campus `?debug=1`), connect over Bluetooth, choose
   `Calliope mini [xxxxx]`, transfer a program from another editor, e.g. the KI-Training data program.
4. Watch the mini: it restarts into the bootloader and **random LEDs** light up (owner's photo).
5. Widget log: `Detected micro:bit DFU Control service — using mini v1/v2 legacy BLE-DFU (e95d1530)`,
   then seven `reconnect attempt … failed: … No Services matching UUID e95d1530…`, `BLE-DFU flash failed`,
   the resume attempt fails with "Kein BLE-DFU-Dienst gefunden", USB prompt. Measured.
6. Proof of what the bootloader offers (outside the browser, Python is not bound by the blocklist):
   `work/v1boot.py` enters the bootloader and lists `00001530-1212-efde-1523-785feabcd123` with
   `00001531/32/34`. Measured.
7. After about 90 s without a transfer the mini goes back to its program by itself. Measured.

**B. Calliope bootloader (control)**

1. Copy the KI-Training data program for mini 1/2 (`calliope-ml-data-dal-*.hex`) to the mini over USB. This
   brings Calliope's bootloader.
2. Transfer a MakeCode 9 program over Bluetooth as in A3.
3. Widget log: bootloader reached on the first attempt (`e95d1530` found), `-> control 01 04` (start), then
   `!!! GATT disconnected during DFU` about 5 s later; the resume takes the mini 3 path and fails; USB prompt.
   The mini stays in the bootloader (`DfuTarg`), and the browser's device list does not show it. Measured.
4. Same with a Python client (`work/legacy_dfu.py <mini 1/2 hex>`): 119 KB program, link lost 4.6 s after the
   start; the 75 KB KI-Training program: start accepted after 3 s of erasing, all 75200 bytes received.
   Measured.

**C. Partial flash, MakeCode 9 → MakeCode 9**

1. Copy MakeCode 9 program A to the mini 2 over USB.
2. Transfer MakeCode 9 program B over Bluetooth.
3. Widget log: runtime hash on the mini equals the file's, MakeCode region `0x34400–0x3bbff`, restart into
   pairing mode, then twice `Calliope is not exposing the partial-flashing service`, then the full flash,
   which fails as in A. Measured once, before #34. #34 fixes the same symptom on the mini 3 (the widget
   gave up before the mini was back after its restart); whether it also cures the mini 2 is not retested.

**What would fix it, in order**

1. v9: build the mini 1/2 part with Calliope's target (`calliope-mini-classic-gcc#open_link`, as 8.2.3–8.2.5),
   so the Calliope bootloader comes with every USB flash. Check with step A1 (`webdfu=True`), and retest the
   whole mini 1/2 program, not only the bootloader.
2. Find out why the link drops while large programs are erased (B4): erase page by page with time for the
   radio in between, or answer the start command before erasing; or ask for a longer connection timeout.
   Until then, programs over about 90–100 KB cannot be flashed over Bluetooth on a mini 1/2 [threshold
   assumed: 89 KB not tried over Bluetooth here, 75 KB worked, 119 KB failed].
3. Find out why the partial-flash service is not reachable in pairing mode on the mini 2 (C3).
4. Widget: resume a mini 1/2 DFU on the mini 1/2 path; let the chooser offer `DfuTarg` too.

## The current case: KI-Training

Compared: live (`calliope-v1.1.0`, widget v0.3.0, library 1.0.0-beta.1) with dev (`41134a9`, widget
`73547e9`, library 1.0.3 from our fork).

- Same program files in both, with the original bootloader on the mini 3.
- `ble-dfu-web.ts`, `ble-flash-web.ts` and `ble-legacy-dfu-web.ts` are unchanged; in `ble.ts` only a comment
  changed. The Bluetooth changes in the library concern Android, iOS and log texts, not the browser.
- Two later commits are not in dev yet: `a9b4889` (files for mini 1/2 and mini 3 in one failed over
  Bluetooth) and `86b9358` (the console names the reason when Bluetooth falls back to USB). The first matters
  when the trainer does not know which mini it is.

**Result:** the mini ran a MakeCode 8.1 program that needs a pairing, and Windows on this PC could not pair.
Neither the trainer nor library 1.0.3 is involved. From an open program, the ML data program went onto the
mini over Bluetooth with the current widget in 72–99 s.

Not checked: whether a MakeCode 8.1 program can be flashed over Bluetooth once Windows pairs again (after a
restart of the PC). The original bootloader then holds the pairing, so only the same computer could finish
the transfer [source].

## Recommendation

0. **Move makecode.calliope.cc off the 8.1 line, or give 8.1 the open link.** This is what hit the owner:
   every program from the live editor needs a pairing, and one stuck pairing on a PC is enough to stop every
   Bluetooth transfer. MakeCode 9 on `/alpha` behaved correctly in all tests.
1. **Decide on one mini 3 bootloader.** Today the fixes exist but do not reach anyone. The candidate is
   `campus-open-v2` (`bc95e37`), the only state with all fixes; it has to be built and tested first. Two of
   the faults it removes show in daily use: hanging after the transfer, and being thrown out when a computer
   tries to pair. The earlier step back was made because the original was the tested one, not because of a
   known fault in the new one.
2. **Move MakeCode to open link everywhere.** MakeCode 9 has it for the program but uses the original
   mini 1/2 bootloader; with the build target `open_link` browsers could flash those minis too.
3. **Fix the two widget faults** above: check the runtime region's end, not only its hash, before a
   partial flash; and stop the partial flash at the end of the program instead of the end of the region.
4. Until then, when Bluetooth does not work: flash once over USB from Blocks, KI-Training or MakeCode 9, so
   that a program without pairing is on the mini. If Windows answers every pairing with "already in
   progress" (in the browser: `Connection already in progress.`), restart the PC.

## Sources

- Repositories under `calliope-dev/firmware` and `calliope-dev/editors`; commits as named above
- Earlier measurements: `calliope-dev/tools/calliope-flash-test` (`ble-test/FINDINGS.md`,
  `flash-test/DFU-SPEEDUP.md`) and `tools/_research/_degradation-trace-2026-06-06.md`
- Measurement logs and scripts of 2026-12-16: kept locally in `D:/tmp/ble-research` (`hw/`, `work/`,
  `chrome/run.mjs`), not in the repository
- [Web Bluetooth blocklist](https://github.com/WebBluetoothCG/registries/blob/master/gatt_blocklist.txt)
- [Chromium, service discovery on Windows](https://github.com/chromium/chromium/blob/main/device/bluetooth/bluetooth_gatt_discoverer_winrt.cc)
- [Microsoft, BluetoothCacheMode](https://learn.microsoft.com/en-us/uwp/api/windows.devices.bluetooth.bluetoothcachemode)
- [micro:bit, Bluetooth pairing](https://makecode.microbit.org/v0/reference/bluetooth/bluetooth-pairing)
