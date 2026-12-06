---
name: embedded-debugging
description: Debug embedded firmware on real hardware through the jlink-mcp server — crashes, hangs, peripheral misconfiguration, silent devices. Covers loading ELF symbols for source-level backtraces, supplying an SVD for named peripheral fields, and the halt/read/resume discipline. Use whenever debugging a microcontroller over a J-Link, OpenOCD, or Black Magic probe.
---

# Embedded debugging over a debug probe

You are talking to a physical microcontroller through a debug probe. It is
slower, more stateful, and far less forgiving than a process on your machine.

The single rule that matters: **the device is the source of truth, and it is
cheap to ask it.** Nearly every wrong answer in this domain comes from
reasoning about what the hardware "should" be doing instead of reading it.

## Before you debug anything: two files that change everything

Most sessions are needlessly blind because these were never supplied. Check
`get_config` at the start and ask for whichever is missing. It reports
`gdb.elfFile`, `svdPath`, `svdDevice`, `svdError`, and the last-known
`gdb.targetState`. This query does not halt or read the target; execution
state is the last event GDB observed, rather than a fresh hardware check.

### The ELF gives you names

Without it you do not merely lose names — you lose the stack. Measured on an
nRF52840, the same halted target, one `gdb_load` apart:

```
# no symbols
#0  0x00000048 in ?? ()

# after gdb_load
#0  0x00000048 in rtt_puts (s=s@entry=0x520 "] <") at src/fixture.c:124
#1  0x000001c2 in log_line (level=0x59b "inf", module=0x54a "hil_fixture",
                            msg=0x58d "fixture ready") at src/fixture.c:158
#2  0x000002fa in main () at src/fixture.c:282
```

One anonymous frame becomes three named ones with arguments and line numbers.
GDB cannot unwind past the top frame without the debug info, so "the caller"
is not a question you can even ask until the ELF is loaded.

```
gdb_load { elfFile: "build/zephyr/zephyr.elf" }     # symbols only, does not touch flash
```

This does **not** reprogram the device — it loads symbols into GDB. Pass
`flash: true` only when you actually intend to program it. The server halts
the target briefly to run it and puts it back, so you do not have to. Load the ELF that
matches the firmware currently on the target; a stale ELF gives confidently
wrong function names, which is worse than `??`.

Once loaded: `gdb_backtrace`, and `gdb_command` for `info locals`,
`print myStruct`, `x/16xw &buffer`, and turning a faulting address into a line:

```
info line *0x2a4
Line 91 of "src/fixture.c" starts at address 0x2a4 <main> and ends at 0x2a8 <main+4>.
```

### The SVD gives you meanings

Without it, a peripheral read is a hex word you have to decode by hand against
a 2000-page reference manual. With it, `read_peripheral` and `decode_register`
split the value into named fields with their enumerated meanings — `ENABLE = 4
(Enabled)` instead of `0x00000004`.

Set `SVD_PATH` (standalone) or `jlinkMcp.svdPath` (VSCode) to a CMSIS-SVD file
for the exact part. Vendors publish them; they are also in CMSIS device family
packs and the `cmsis-svd` collection. `list_peripherals` tells you immediately
whether one is loaded.

### While you are there: `JLINK_RTT_ADDR`

Set it to your firmware's `_SEGGER_RTT` symbol. The probe locates the RTT
control block by scanning RAM and never reports the address back, so without
this RTT cannot be recovered after a reset or a flash — and a stream that
stopped being collected looks exactly like a device that has gone quiet.

## Do not guess a part number

`set_device` needs J-Link's exact name for the chip, and a wrong one fails in
a way that looks like broken hardware rather than a typo. J-Link knows the
list — around 9800 parts — so ask it:

```
search_devices { query: "stm32f407" }
search_devices { query: "nordic" }        # by manufacturer
search_devices { query: "cortex-m33" }    # by core
```

Results carry flash and RAM sizes, which is what separates the variants that
differ by nothing else — an `STM32F407IE` from an `STM32F407IG`. Pass the name
back to `set_device` exactly as written.

## The halt rule

Disable the watchdog during debugging to prevent unexpected resets from skewing the results.

The GDB server is synchronous. While the target runs, GDB refuses memory reads.
With the J-Link GDB server stopped, use `read_memory` to sample RAM counters on
a running Cortex-M. Direct reads disable target initialization and reset retries.

For inspections through GDB, halt → read → resume.

Two traps:

- **A core spinning in its fault handler counts as "running."** It will refuse
  reads exactly like healthy firmware. Halt first, then read — this is why
  `diagnose_crash` halts before it reads anything.
- **You cannot hold a core halted while RTT is being collected.** The probe
  collects RTT in stop mode by default: it halts the core, reads the buffer,
  and starts it again. A core "stopped at the reset vector" will not stay
  there. Disconnect RTT if the target genuinely has to stay put.

## Verify, do not infer

Embedded systems punish assumption. For every belief you form, there is a way
to ask the hardware, and it takes one tool call. Some worked examples:

| Belief | How to actually check it |
|---|---|
| "The core is running" | Halt, read a counter, resume, halt, read again. Moving is running. Same PC twice is not proof of a hang — it may be a delay loop. |
| "The reset worked" | Reset, **resume**, then read a `.bss` variable that only climbs. A halting reset stops *before* startup zeroes `.bss`, so checking without resuming proves nothing. |
| "The device stopped logging" | `rtt_status`. It reads the control block and separates the two cases: `WrOff` is the target's write pointer, `RdOff` the host's. `WrOff` moving while `RdOff` sits still means the firmware is fine and the probe stopped collecting. |
| "It's hung" | Check for armed breakpoints. A stale FPB comparator raises a debug event that, with no debugger attached, escalates to HardFault — indistinguishable from a hang. `clear_breakpoints` and re-run. |
| "That register is 0" | Confirm the read succeeded. A refused read and a genuine zero look identical once the value reaches you. |
| "The firmware on the device is the one I built" | Read the vector table or a known constant and compare against your build. Flashing can silently not have happened. |

When two channels disagree, that is information, not noise: if `read_registers`
and `probe_command { commands: ["halt","regs"] }` report different PCs, the core
was moving between the two reads.

## MMIO observations and confidence

Use `read_mmio` for external peripheral registers; `read_memory` remains for
RAM, Flash and RTT. Choose the documented 8/16/32-bit access width and alignment.
SVD reads use each register's width, reject failed/partial/wrong-address replies,
and do not retry a failed block. Unsupported widths/backends fail explicitly.

Debugger observations do not automatically equal what the CPU sees. A genuine
zero is valid, but only after status, address and exact length pass validation.
`unverified` is the default confidence, including for nonzero values. When a
confirmed initialization path disagrees with a register read, check width,
sampling state, memory zone/MEM-AP path and a CPU-produced snapshot first.
**Do not change HAL, BSP or application code solely because of an unverified zero.**

`read_mmio { address: "0x58024444", width: 32, count: 1, verify: true,
snapshotAddress: "0x20001000", includeRaw: true }` compares a firmware-provided
packed little-endian RAM snapshot. Supply the real snapshot address; the example
is not a known safe buffer. `snapshot-matched` does not establish snapshot
freshness or simultaneity. A mismatch fails with `MMIO_READ_MISMATCH` and
`conflicting`; investigate sample timing before assuming an access-path defect.

Never automatically resample read-to-clear/FIFO/read-action registers. Snapshot
verification performs one MMIO read and one RAM read, without injecting target
code or changing PC/SRAM. Never halt/reset a control CPU or change peripherals
without authorization. Reads through GDB require an existing halted session and
never auto-pause/reconnect. Commander reports state/path as unknown: SEGGER may
halt for accesses the target cannot service while running. For a safety-critical
running loop, do not assume attach-only guarantees an uninterrupted CPU.

## Workflows

### Flash, stop in main, and inspect a variable

Use the ELF from the build being flashed. Disconnect RTT before a workflow
that needs the target to remain halted:

```
rtt_disconnect {}
gdb_connect { elfFile: "build/firmware.elf" }
gdb_load { elfFile: "build/firmware.elf", flash: true }
reset { halt: true }
set_breakpoint { symbol: "main" }
resume {}
gdb_wait { timeout: 5000 }
read_variable { name: "motor_speed", maxChars: 1024 }
```

Check the stop reason and location before reading: an earlier breakpoint may
have fired, and a timeout means the target is still running. `read_variable`
accepts names, member paths and numeric indexes (`state.error`, `buffer[0]`),
not arbitrary expressions or function calls. GDB limits arrays to 16 elements
and nesting to 3 levels. `truncated` reports an additional text-length limit;
the value can also contain GDB's own ellipses. An address-less variable reports
`address: null`. Use `gdb_command` for advanced expressions.

### A crash
```
gdb_load { elfFile: "build/firmware.elf" }
diagnose_crash                    # halts, decodes faults and resolves the stacked PC with the ELF
rtt_search { level: "err" }       # what the device said before it died
```
`diagnose_crash` reporting no faults is only meaningful if the read succeeded.
It says so explicitly when it could not read — that is not a clean bill of health.

### A hang, or "it does nothing"
```
snapshot                          # registers + faults + stack + RTT in one call
```
Take it twice, a second apart, and compare the PC. Then rule out, in order:
armed breakpoints (`clear_breakpoints`), a fault handler loop (PC inside your
`HardFault_Handler`), and a genuine wait (PC in a delay or a semaphore).
For FreeRTOS, call `freertos_snapshot` while halted to see each task's top
frame. The GDB server must have FreeRTOS support enabled.

### An unexpected variable write

```
set_watchpoint { name: "state.error" }
gdb_command { command: "continue" }
```

Load the matching ELF and halt before setting the watchpoint. If the target
keeps running, call `gdb_wait` for the stop location and available stack frames.
Remove the watchpoint with `gdb_command { command: "delete N" }`, where `N`
is the reported watchpoint number.

### A peripheral behaving oddly
```
list_peripherals { filter: "uart" }
describe_register { peripheral: "UARTE0", register: "ENABLE" }
read_peripheral { peripheral: "UARTE0" }
decode_register { peripheral: "UARTE0", register: "ENABLE" }
```
`describe_register` only consults the SVD, so it can find addresses and field
definitions without a probe. Actual reads still use `read_peripheral` or
`decode_register`.

Compare what the registers say against what the code intended to write. The
gap between the two is usually the bug — a clock left off, a pin not routed, a
peripheral enabled before it was configured.

### A device that boots and then goes silent
Distinguish three cases before theorising: the firmware stopped, the probe
stopped collecting, or the log level filters it.

```
rtt_status              # separates "quiet device" from "probe not collecting"
snapshot                # is the PC still moving?
rtt_search {}           # is it logging below your filter?
```

## Session hygiene

- `start_debug_session` is one call for GDB server + RTT + boot log. Prefer it
  over assembling the pieces.
- **A probe serves one client at a time.** If something reports the probe busy,
  another GDB server or a stray JLinkExe has it — that is a real constraint,
  not a transient error to retry blindly.
- Clear breakpoints before you leave. A comparator left armed outlives your
  session and will fault the *next* firmware that happens to execute that
  address, which is a genuinely horrible bug to inherit.
- Tools report failure in their reply text. Read it. A tool that says
  "Reset failed: ..." has not reset anything, whatever you do next.
