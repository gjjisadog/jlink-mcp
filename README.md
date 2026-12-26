<p align="center">
  <img src="logo.png" alt="jlink-mcp logo" width="200">
</p>

<h1 align="center">jlink-mcp</h1>

<p align="center">
  <strong>Give AI hands to touch silicon.</strong><br>
  An MCP server that lets LLMs debug embedded devices through SEGGER J-Link probes.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/MCP-Server-blue?style=for-the-badge" alt="MCP Server">
  <img src="https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/J--Link-SEGGER-00979D?style=for-the-badge" alt="J-Link">
  <img src="https://img.shields.io/badge/ARM-Cortex--M-0091BD?style=for-the-badge" alt="ARM Cortex-M">
</p>

<p align="center">
  <a href="https://github.com/Klievan/jlink-mcp/stargazers"><img src="https://img.shields.io/github/stars/Klievan/jlink-mcp?style=flat-square" alt="GitHub Stars"></a>
  <a href="https://github.com/Klievan/jlink-mcp/blob/main/LICENSE"><img src="https://img.shields.io/github/license/Klievan/jlink-mcp?style=flat-square" alt="License"></a>
  <a href="https://www.npmjs.com/package/jlink-mcp"><img src="https://img.shields.io/npm/v/jlink-mcp?style=flat-square&color=cb0000" alt="npm"></a>
  <a href="https://www.npmjs.com/package/jlink-mcp"><img src="https://img.shields.io/npm/d18m/jlink-mcp?style=flat-square&color=cb0000" alt="npm downloads"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=Klievan.jlink-mcp"><img src="https://img.shields.io/badge/VS%20Code-Marketplace-007ACC?style=flat-square&logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace"></a>
  <a href="https://github.com/Klievan/jlink-mcp/releases/latest"><img src="https://img.shields.io/github/v/release/Klievan/jlink-mcp?style=flat-square" alt="Latest release"></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-Compatible-green?style=flat-square" alt="MCP Compatible"></a>
  <a href="https://github.com/Klievan/jlink-mcp/actions/workflows/ci.yml"><img src="https://github.com/Klievan/jlink-mcp/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/Klievan/jlink-mcp/actions/workflows/hil.yml"><img src="https://img.shields.io/badge/tested%20on-real%20nRF52840-brightgreen?style=flat-square" alt="Hardware tested"></a>
</p>

---

## See it work

<p align="center">
  <img src="demo/jlink-mcp-demo.gif" alt="A terminal session: the MCP server finds the probe, flashes firmware, opens a debug session, streams RTT logs, injects a fault, and decodes the resulting HardFault — naming the faulting instruction." width="100%">
</p>

<p align="center">
  <em>Real MCP tool calls against a real nRF52840-DK. Reproduce it yourself: <code>npm run demo</code></em>
</p>

Your firmware just crashed. One tool call:

```
> diagnose_crash

## Crash Diagnosis

### CPU State
Core: PC=0x000000B8 SP=0x2003FFA8 R0=0x0000000A R1=0x000007FF R2=0x00000001 ...
Status: XPSR=0x21000003 CONTROL=0x00000000 PRIMASK=0x00000000 ...
Stack: MSP=0x2003FFA8 PSP=0x00000000

⚠ CPU is in exception handler (IPSR=0x00000003)

### Fault Registers
CFSR=0x01000000 HFSR=0x40000000 DFSR=0x00000000 MMFAR=0xe000edf8 BFAR=0xe000edf8

### Decoded Faults
## UsageFault (UFSR):
  - UNALIGNED: Unaligned memory access
## HardFault (HFSR):
  - FORCED: Forced HardFault (escalated from configurable fault)

### Exception Stack Frame
  R0    = 0x0000000A     R1  = 0x000007FF
  R12   = 0x00000000     LR  = 0x000001F5
  PC    = 0x00000254     xPSR = 0x21000000

→ Faulting instruction at PC=0x00000254

### Recent Errors/Warnings from RTT
  [WRN] sensor_drv: sample out of range, clamping seq=2
```

Fault decoded, exception frame unwound, faulting instruction named, and the
device's own log correlated — from one call, without a human reading a
datasheet to find out what bit 24 of CFSR means.

### And it knows what the silicon is

Point it at your target's CMSIS-SVD file and peripheral registers stop being
hex:

```
> read_peripheral FICR

FICR @ 0x10000000
INFO.PART @ 0x10000100 = 0x00052840  (read-only)
  [31:0]    PART             0x52840 → N52840
INFO.RAM @ 0x1000010C = 0x00000100  (read-only)
  [31:0]    RAM              0x100 → K256
INFO.FLASH @ 0x10000110 = 0x00000400  (read-only)
  [31:0]    FLASH            0x400 → K1024
```

`0x400` means 1024 KB of flash — but only if you know that, and an LLM guessing
at bit layouts is exactly the failure this avoids. The addresses come from the
vendor's own description, and the meanings from its enumerations.

*Both transcripts are verbatim output from an nRF52840-DK in this project's
hardware test suite.*

## What is this?

**jlink-mcp** connects AI assistants (Claude, Copilot, etc.) to your embedded hardware via [SEGGER J-Link](https://www.segger.com/products/debug-probes/j-link/) debug probes using the [Model Context Protocol](https://modelcontextprotocol.io).

Instead of manually typing J-Link commands, your AI assistant can:

- **Read registers and memory** to understand device state
- **Flash firmware** and reset devices
- **Stream RTT logs** and search them by level/module/regex
- **Diagnose crashes** by auto-decoding ARM Cortex-M fault registers
- **Control execution** — halt, step, resume, breakpoints
- **Start GDB servers** for full debugging sessions

> Also supports **OpenOCD** (ST-Link, CMSIS-DAP, FTDI) and **Black Magic Probe** backends.

## Installing

You need the [SEGGER J-Link software](https://www.segger.com/downloads/jlink/)
— that is what this server drives — a probe connected to an ARM Cortex-M
target, and Node 18+. For the other backends, OpenOCD or `arm-none-eabi-gdb`
instead.

### Install this repository's release

This repository distributes [Klievan/jlink-mcp](https://github.com/Klievan/jlink-mcp)
under its original MIT license. Downloadable packages are available in
[GitHub Releases](https://github.com/gjjisadog/jlink-mcp/releases).

Install the bundled server without cloning or building the source:

```bash
npm install --global https://github.com/gjjisadog/jlink-mcp/releases/download/v0.11.0/jlink-mcp-0.11.0.tgz
codex mcp add jlink-mcp -- jlink-mcp
```

The server uses stdio. Select your chip with `set_device` after connecting.
Source-level debugging also needs `arm-none-eabi-gdb` on PATH, or its absolute
path supplied through `GDB_PATH` in your MCP configuration.

### Windows x64 offline installer

Download `jlink-mcp-0.11.0-windows-x64.zip` from the
[Windows release](https://github.com/gjjisadog/jlink-mcp/releases/tag/v0.11.0),
extract it, and run `install.cmd`. The ZIP includes the Node.js runtime and
bundled server, so installation needs no network access, npm, or administrator
rights. It registers with Codex when the Codex CLI is available and also
generates a `codex-mcp.toml` configuration for manual setup.

Install the J-Link software first. The installer records its location for MCP
launches and asks for `-JLinkInstallDir` when it finds multiple versions.
Source-level debugging also requires GDB.
See [Windows installation details](packaging/windows/README-Windows.md).

### DeepSeek Harness

Download the [DSH plugin archive](https://github.com/gjjisadog/jlink-mcp/releases/download/dsh-v0.11.0/jlink-mcp-0.11.0.tgz)
and run the following command from the download directory.
Use a Node.js version supported by DSH and keep `node` on DSH's PATH.

```bash
dsh plugin --profile web add ./jlink-mcp-0.11.0.tgz
```

Replace `web` with the profile you use, such as `desktop`. The bundle starts the packaged
MCP server over stdio and registers the `embedded-debugging` skill.
Restart the profile, then ask DSH to call `mcp__jlink__check_setup` to check
your local tools and `mcp__jlink__set_device` to select your target.

### Upstream installation options

**Claude Code** — from the plugin marketplace. This brings the
`embedded-debugging` skill along with the server, which is what stops an
assistant guessing at your hardware:

```
/plugin marketplace add Klievan/jlink-mcp
/plugin install jlink-mcp
```

**Any other agent** — point it at this repository and ask it to set itself up:

> Install the MCP server at https://github.com/Klievan/jlink-mcp and configure
> it for my board.

It will find what it needs here. If you would rather do it by hand, the server
is on npm and needs no build step: `npx -y jlink-mcp`, with `JLINK_DEVICE` set
to your target. [`mcp-config.json`](mcp-config.json) is a config you can paste.

**VS Code** — install
[the extension](https://marketplace.visualstudio.com/items?itemName=Klievan.jlink-mcp).
It registers the server for Copilot Chat, Claude, and any MCP-aware client, so
there is nothing to configure.

**Nix / NixOS** — run directly from the flake without installing:

```bash
# Run standalone MCP server
nix run github:Klievan/jlink-mcp

# Or in an MCP client configuration (e.g. Claude Desktop / Claude Code)
# "command": "nix", "args": ["run", "github:Klievan/jlink-mcp", "--"]
```

Or add `jlink-mcp` and `jlink-mcp-skills` to your system configuration or flake:

```nix
# flake.nix inputs
inputs.jlink-mcp.url = "github:Klievan/jlink-mcp";

# In your packages:
inputs.jlink-mcp.packages.''${system}.jlink-mcp
inputs.jlink-mcp.packages.''${system}.jlink-mcp-skills
```

> **Note for NixOS users:** Add your preferred probe tools (`segger-jlink` / `segger-jlink-headless`, `openocd`, or `gdb`) to `environment.systemPackages` or your `devShell`. `segger-jlink` requires `nixpkgs.config.allowUnfree = true;` and `services.udev.packages = [ pkgs.segger-jlink ];` for probe USB permissions.

### Then check it

Ask for `check_setup`. One call, and it says what is missing and what to do:

```
Not ready to debug yet.

OK    probe software — J-Link software found at /Applications/SEGGER/JLink
BLOCK probe — none detected (Connecting to J-Link via USB...FAILED). Check the USB cable.
BLOCK target device — not set. Find the exact name with search_devices, then set_device.
note  SVD — not loaded, so peripheral reads stay raw hex. Set SVD_PATH to a CMSIS-SVD file.
```

You do not need your device's exact part number up front. `search_devices`
searches all 9800 that J-Link supports, by part number, manufacturer, or core.

### Watch registers and variables in a browser

Ask your MCP client to **open the watch dashboard** (`open_watch_dashboard`). Open the returned local URL in the Codex browser sidebar, another sidebar browser, or a regular browser on the machine running the MCP server.

For live variable sampling on a Cortex-M target with SEGGER J-Link GDB Server:

1. Connect the primary debugger with `gdb_connect` and load the firmware's matching debug ELF, either at connect time or with `gdb_load`.
2. Call `open_watch_dashboard` while the target is already halted. This prepares a read-only auxiliary GDB connection to the same server. If you open it mid-run, the page waits for the next halt to attach.
3. Add a global variable, a member such as `state.error`, or an array element such as `buffer[0]`. Resume the target from the primary debugger. The visible page requests its next sample 500 ms after the previous one finishes.

The **外设寄存器** selector accepts SVD paths such as `UARTE0.ENABLE` after `set_svd_path`. Registers marked write-only or with known read side effects are excluded. The CPU register table shows the most recent **halted** sample and its timestamp. Pausing page refresh only pauses sampling. A session supports up to 16 watch items per page. Sampling requires a server that accepts the auxiliary client and a target that supports background memory access. [SEGGER memory access modes](https://kb.segger.com/Memory_accesses)

## Tools (56)

### Workflow Tools (start here)

| Tool | Description |
|------|-------------|
| `start_debug_session` | **One-call setup.** Starts GDB server + connects RTT + returns boot log. |
| `snapshot` | Captures full device state: registers, fault status, stack dump, RTT output. |
| `diagnose_crash` | Decodes Cortex-M fault registers, uses EXC_RETURN to select the exception stack, and resolves its stacked PC with the loaded debug ELF. |

### Device Setup

| Tool | Description |
|------|-------------|
| `list_devices` | Scan for connected probes and show the configured target |
| `set_device` | Change the target device at runtime — no restart needed |
| `set_serial_number` | Change the probe serial number at runtime (for multi-probe setups) |
| `get_config` | Current target/probe, ELF/SVD paths, RTT and last-known GDB execution state; does not read the target |

### Device Control

| Tool | Description |
|------|-------------|
| `device_info` | Probe type, target CPU, compact register summary |
| `halt` | Halt CPU |
| `resume` | Resume CPU |
| `reset` | Reset device. `halt` stops it at the reset vector; `strategy` picks a [J-Link reset type](https://kb.segger.com/J-Link_Reset_Strategies), or omit it and let J-Link choose |
| `step` | Single-step one instruction |

### Peripherals (CMSIS-SVD)

Set `jlinkMcp.svdPath` to your target's SVD — the same file Cortex-Debug takes
as `svdFile`. Vendors publish one per part.

| Tool | Description |
|------|-------------|
| `list_peripherals` | Every peripheral and base address on the chip |
| `describe_register` | Register address, width, access, reset value and field enums from SVD; works without a probe |
| `read_peripheral` | Read a peripheral's registers and decode each one's bit fields by name |
| `decode_register` | Decode one register — read from the device, or interpret a value you already have |

### Memory & Registers

| Tool | Description |
|------|-------------|
| `read_mmio` | Read explicit-width peripheral values with provenance and optional firmware snapshot comparison |
| `read_memory` | Read memory at address (clean hex dump output) |
| `write_memory` | Write 32-bit value to address |
| `read_registers` | All CPU registers in compact format |
| `read_register` | Read specific register (PC, SP, R0-R12, etc.) |
| `read_variable` | Variable address, type and bounded value from GDB symbols; halt first |

To sample counters in RAM while Cortex-M firmware runs, use `read_memory`
with the J-Link GDB server stopped. Each call requests a direct attach with
target initialization and reset retries disabled. If a GDB client is already
connected, `read_memory` uses that session and requires the core to be halted.

### Flash

| Tool | Description |
|------|-------------|
| `flash` | Flash .hex/.bin/.elf firmware. On J-Link, `allowMassErase: true` authorizes one recovery before downloading if protection is detected. |
| `erase` | Erase entire flash |
| `unlock_support` | Look up the recovery method for an exact J-Link `device` or the current selection, without attaching to the target. |
| `unlock_target` | Recover the selected target and verify access. Requires `confirmMassErase: true`. |

Recovery can erase firmware and calibration data and restore factory option bytes. Consent applies to one call. Select the exact chip with `set_device`. If several USB probes are present, select one with `set_serial_number`. Automatic flashing requires a readable firmware file and positive evidence of protection. Supply a hexadecimal `baseAddress` for a raw binary.

| SEGGER recovery method | Target families |
|------|-------------|
| Commander | Stellaris LM3S, Kinetis MK parts, EFM32G, LPC5460x |
| Device Provisioner over SWD | STM32 C0, F0–F4, F72–F77, G0x0/G0x1, G4, H743/745/747/750/753/755/757, H7A3/B3, L0/L1/L4/L5, classic WB and WL parts |
| Native connection-time erase offer | GD32F1xx/F2xx/F3xx/F403, AT32F403A/F407, nRF52840, and STM32U5 when SEGGER offers password-free recovery |

Both recovery tools use Python 3 (`python` on Windows, `python3` elsewhere) and the shared library in the SEGGER installation. The helper uses the Python standard library. DevPro also needs the matching SEGGER `.pex` script. The process checks the probe serial, then verifies CPUID and access to the first flash bank after recovery. Some devices require a physical power cycle. The standalone LM3S unlock can perform a mass erase even when its disabled debug port prevents diagnosis. Automatic flashing stops in that situation.

Normal Commander and GDB sessions use the host's SEGGER settings. A previously saved “always unlock” selection can independently erase a chip on connect. For interactive and production setups on the same host, check the saved setting in J-Link Configurator. [SEGGER unlock dialog settings](https://kb.segger.com/UM08001#Reset_unlock_message_box)

### Breakpoints

| Tool | Description |
|------|-------------|
| `set_breakpoint` | Set breakpoint by `address` or function `symbol` (exactly one); symbols require a halted GDB session |
| `set_watchpoint` | Create a hardware write watchpoint by variable `name` or hex `address`; address watches accept a `size` of 1, 2 or 4 bytes |
| `clear_breakpoints` | Halt the target, clear debugger breakpoints, and disarm stale Cortex-M debug comparators and watchpoints. Call `resume` to continue execution. |

Connect GDB, halt, and load the matching ELF for variable names. For example,
call `set_watchpoint` with `{"name":"state.error"}`, then use `gdb_command` with
`{"command":"continue"}`. GDB checks hardware comparator availability when
continuing. If execution is still running, use `gdb_wait`. The stop report
includes the location, values reported by GDB, and up to eight stack frames
when available. GDB may continue past a write that leaves the value unchanged.
Remove a watchpoint by its number with `gdb_command` and
`{"command":"delete 3"}` (replace `3` with the reported number).

### GDB Server

| Tool | Description |
|------|-------------|
| `gdb_server_start` | Start probe's GDB server |
| `gdb_server_stop` | Stop GDB server + disconnect RTT |
| `gdb_server_status` | GDB server, RTT, and proxy status |

### Source-Level Debugging

Attach a real GDB client for symbol-aware work — backtraces, variable
inspection, and stepping by source line rather than by instruction.

| Tool | Description |
|------|-------------|
| `gdb_connect` | Attach a GDB client (auto-starts the server; optional ELF for symbols) |
| `gdb_load` | Load an ELF for debug symbols, optionally flashing it too |
| `gdb_backtrace` | Call stack, optionally with locals in each frame |
| `gdb_command` | Run any GDB command — `print sensor_state`, `info threads`, `break main` |
| `gdb_wait` | Wait for the target to stop (after a continue or a breakpoint) |
| `freertos_snapshot` | List tasks and top frames from an RTOS-aware GDB server while halted. `*` marks GDB's selected thread. |
| `gdb_disconnect` | Detach the client, clearing breakpoints and debug hardware |

For FreeRTOS, point `JLINK_RTOS_PLUGIN` (VS Code: `jlinkMcp.jlink.rtosPlugin`)
at the installed `GDBServer/RTOSPlugin_FreeRTOS` library (platform extension
`.dll`, `.so`, or `.dylib`), then restart J-Link GDB Server. With OpenOCD, enable
`-rtos FreeRTOS` in the [target configuration](https://openocd.org/doc/html/GDB-and-OpenOCD.html#RTOS-Support).
Load the matching ELF, let the scheduler start, then halt and call
`freertos_snapshot`.

For crash source locations, load the matching debug ELF before calling
`diagnose_crash`. The tool recognizes the classic Cortex-M EXC_RETURN
encodings. If the handler altered MSP and GDB cannot unwind it, stop at the
handler entry to inspect the original frame.

### RTT (Real-Time Transfer)

| Tool | Description |
|------|-------------|
| `rtt_connect` | Connect to RTT telnet port |
| `rtt_disconnect` | Disconnect from RTT |
| `rtt_read` | Read recent log lines (ANSI stripped, Zephyr format parsed) |
| `rtt_search` | **Filter logs** by level (`err`/`wrn`/`inf`/`dbg`), module, or regex |
| `rtt_send` | Send data to device via RTT down-channel |
| `rtt_clear` | Clear RTT buffer |

### Telnet Proxy (Trice / Pigweed)

| Tool | Description |
|------|-------------|
| `telnet_proxy_start` | Start TCP proxy that tees RTT for external detokenizers |
| `telnet_proxy_stop` | Stop proxy |
| `telnet_proxy_status` | Proxy connection status |
| `telnet_proxy_read` | Read raw proxy buffer |

### Advanced

| Tool | Description |
|------|-------------|
| `probe_command` | Execute raw probe commands |
| `get_config` | Current probe and server configuration |

## The status bar knows who has the probe

A J-Link serves one client at a time, so a GDB server left running blocks
everything else — and the usual way that happens is an assistant starting one
through MCP and nobody noticing. The extension cannot detect that by
remembering what it did: the MCP server runs in a separate process, so an
LLM-started server is invisible to it.

So it watches the GDB port instead, which is true whoever is responsible. When
something is listening the status bar turns amber and reads
**J-Link · MCP · 47m** — who started it, and how long ago. Those are the two
facts that turn "something has the probe" into "the assistant has had it since
before lunch". Clicking offers to stop it.

The tooltip carries the rest: device, ports, whether RTT is up, and why it
matters. And it never claims an uptime it did not watch — a server that was
already running when the window opened is reported as *known about* for that
long, not *up* for it.

It will not kill a process it cannot identify as a J-Link GDB server. A
listening port proves something is there, not that it is ours.

## The skill

The tools tell a model *what it can do*. They do not tell it what is worth
doing, and two things go wrong constantly without that: models never think to
load the ELF, so every backtrace is bare addresses; and they reason about what
the hardware should be doing instead of spending one call asking it.

`skills/embedded-debugging/SKILL.md` is a Claude Code skill that covers both —
the two files that change everything (ELF for names, SVD for meanings), the
halt/read/resume rule, workflows for crashes, hangs, peripherals and silent
devices, and a table of beliefs paired with the tool call that actually checks
each one.

Claude Code picks it up if you install this repo as a plugin
(`.claude-plugin/plugin.json`), or you can copy the directory into
`.claude/skills/` in your firmware project. MCP itself has no notion of skills
— its portable equivalent is prompts, and this server ships four.

Its claims are tested. `test/hil/s04-symbols.test.ts` proves on real silicon
that a backtrace without symbols has no function names, that loading the ELF
gives them, and that a symbols-only load does not reprogram the device.

## Multi-Probe Support

jlink-mcp supports multiple debug probe backends through a common `ProbeBackend` abstraction:

| Backend | Probe Hardware | Status | RTT Support |
|---------|---------------|--------|-------------|
| **J-Link** | SEGGER J-Link, J-Link OB, J-Link EDU | Production | Yes |
| **OpenOCD** | ST-Link, CMSIS-DAP, FTDI, J-Link (via OpenOCD) | Beta | No |
| **Black Magic Probe** | BMP (built-in GDB server on serial) | Beta | No |
| **probe-rs** | All probe-rs supported probes | Planned | Planned |

### Selecting a Backend

```bash
# J-Link (default)
PROBE_TYPE=jlink JLINK_DEVICE=nRF52840_XXAA node out/mcp/standalone.js

# OpenOCD with ST-Link
PROBE_TYPE=openocd \
  OPENOCD_INTERFACE=interface/stlink.cfg \
  OPENOCD_TARGET=target/stm32f4x.cfg \
  node out/mcp/standalone.js

# Black Magic Probe
PROBE_TYPE=blackmagic \
  BMP_SERIAL_PORT=/dev/ttyACM0 \
  node out/mcp/standalone.js
```

## Architecture

```
┌─────────────────────────────────────────────────────┐
│                    MCP Client                        │
│          (Claude, Copilot, any MCP client)           │
└──────────────────────┬──────────────────────────────┘
                       │ JSON-RPC over stdio
┌──────────────────────▼──────────────────────────────┐
│                  jlink-mcp                           │
│                                                      │
│  ┌──────────┐  ┌──────────┐  ┌───────────────────┐  │
│  │ 31 Tools │  │4 Resources│  │    4 Prompts      │  │
│  └────┬─────┘  └────┬─────┘  └───────┬───────────┘  │
│       │              │                │              │
│  ┌────▼──────────────▼────────────────▼───────────┐  │
│  │              ProbeBackend                       │  │
│  │  ┌─────────┐ ┌─────────┐ ┌──────────────────┐  │  │
│  │  │ J-Link  │ │ OpenOCD │ │ Black Magic Probe│  │  │
│  │  └────┬────┘ └────┬────┘ └────────┬─────────┘  │  │
│  └───────┼───────────┼───────────────┼─────────────┘  │
│          │           │               │              │
│  ┌───────▼───┐ ┌─────▼────┐ ┌───────▼──────────┐  │
│  │ RTTClient │ │TelnetProxy│ │  ProcessManager  │  │
│  └───────────┘ └──────────┘ └──────────────────┘  │
└─────────────────────────────────────────────────────┘
                       │
          ┌────────────▼────────────┐
          │    Debug Probe (USB)    │
          │  → Target MCU (SWD/JTAG)│
          └─────────────────────────┘
```

### Source Layout

```
src/
├── probe/
│   ├── backend.ts      # ProbeBackend abstract class + shared utilities
│   ├── jlink.ts        # SEGGER J-Link implementation
│   ├── openocd.ts      # OpenOCD implementation
│   ├── blackmagic.ts   # Black Magic Probe implementation
│   └── factory.ts      # Probe creation from config
├── mcp/
│   ├── server.ts       # MCP server (56 tools, 4 resources, 4 prompts)
│   └── standalone.ts   # Standalone entry (stdio transport)
├── rtt/
│   └── rtt-client.ts   # RTT client with ANSI stripping + Zephyr log parsing
├── telnet/
│   └── telnet-proxy.ts # TCP proxy for Trice/Pigweed detokenizer
├── utils/
│   ├── config.ts       # VSCode settings / env var config
│   ├── logger.ts       # Logging
│   └── process-manager.ts # Child process lifecycle
└── extension.ts        # VSCode extension + MCP provider registration
```

## Design Decisions (LLM-Optimized)

This server was built by having an AI use it against real hardware, then fixing every friction point.

### What `read_registers` would give you

Raw `JLinkExe` output for `halt; regs` — **77 lines**, of which about six carry
information. Every token here costs context, and the register values are buried
in the middle:

```
SEGGER J-Link Commander V9.70 (Compiled Aug 19 2026 12:16:13)
DLL version V9.70, compiled Aug 19 2026 12:15:25
Connecting to J-Link ...O.K.
Firmware: J-Link OB-nRF5340-NordicSemi compiled Jun 11 2026 13:12:28
Hardware version: V1.00
J-Link uptime (since boot): 0d 00h 34m 29s
S/N: 1050298247
License(s): RDI, FlashBP, FlashDL, JFlash, GDB
...30 more lines of connect banner...
PC = 00000044, CycleCnt = 00EB67E5
R0 = 20000000, R1 = 9D56C547, R2 = 00000000, R3 = 00000000
...
FPS0 = 00000000, FPS1 = 00000000, FPS2 = 00000000, FPS3 = 00000000
...28 more lines of zeroed FP registers...
```

### What it actually gives you

**Three lines.** Same information, grouped by what you would ask for:

```
Core: PC=0x00000046 SP=0x20010000 R0=0x20000000 R1=0x01D43416 R2=0x00000000 ...
Status: XPSR=0x01000000 CONTROL=0x00000000 PRIMASK=0x00000000 BASEPRI=0x00000000
Stack: MSP=0x20010000 PSP=0x00000000
```

Both captured from the same board. The rest of the design follows the same rule
— return what was asked for, and nothing else:

- **Output parsing** strips the connection banner. Only data comes back.
- **Registers** are compact and grouped (core / status / stack).
- **FP registers** only shown if non-zero (they're usually all zeros).
- **RTT output** has ANSI escape codes stripped and Zephyr log format parsed into structured fields.
- **Composite tools** (`start_debug_session`, `snapshot`, `diagnose_crash`) replace multi-step workflows with single calls.
- **Fault decoding** is automatic — reads CFSR/HFSR/MMFAR/BFAR and explains each bit.
- **`rtt_search`** lets you find errors without reading the entire log.
- **Peripheral registers** decode through the vendor's own CMSIS-SVD, so the
  model reads `RAM = K256` rather than guessing what `0x100` means in that
  field of that register.
- **Failures say what to do.** "Target is running; use halt" beats "could not
  read memory", and a fault-register read that did not happen reports itself
  rather than decoding zeroes into "no faults detected".

## Verified on real hardware

Most of what can go wrong between an LLM and a debug probe fails *quietly*: a
tool returns success with an empty payload, a parser drops half a line, a
session dies and the next command reports something plausible instead. None of
that is visible from reading the code, and a test suite that asserts "the call
did not error" passes on all of it.

So this project runs a hardware tier: **58 tests against a real nRF52840-DK**
on a self-hosted runner, driving the actual MCP server over stdio exactly as a
client would. It covers probe discovery, flash and verify, halt/step/resume
under a live GDB session, memory and peripheral reads, RTT streaming and
filtering, and crash diagnosis against faults injected on demand.

It has caught bugs that had been shipping green, including:

- `diagnose_crash` reporting **"No faults detected" during real crashes** — the
  memory-dump parser was dropping half of every line
- **every GDB-routed tool returning empty output** while the server reported
  itself healthy
- sessions leaving the target **unbootable**, with breakpoint comparators still
  armed that no reset clears
- `reset` reporting success while **doing nothing at all** — the GDB server is a
  synchronous remote and refuses commands while the target runs, so every
  command of the reset sequence was rejected in turn and the failure discarded
- the session teardown that disarms debug hardware being **refused in its
  entirety** for the same reason, and reporting "debug hardware disarmed"
  regardless — the fix above is what made this one visible
- a GDB server reported **running when it had already exited**, because startup
  returned on the spawn without waiting to see whether it got the probe
- **RTT going silent after a reset or a flash** — the target was still logging
  and the probe had stopped collecting, which reads exactly like a quiet
  device. Caught by reading the control block from both ends: 490 bytes
  written by the firmware, none collected
- an **assignment that was silently discarded**, taking RTT out for the rest of
  the session — the flag guarding it asked whether a state enum read
  `GDB_RUNNING`, when the question it meant to ask was whether the GDB server
  was running

Every one of those reported success. That is the point of the hardware tier,
and the reason the suites assert on parsed content rather than on the call
having returned without error — a suite that checked for errors would have
passed on all of them.

Raw probe output captured during those runs is committed as golden transcripts,
so a fast unit tier replays real device bytes in seconds on any machine —
no probe required to catch a format regression.

```bash
npm test          # ~257 tests, seconds, no hardware
npm run test:hil  # hardware tier; needs HIL=1 and a probe
```

## Environment Variables

### J-Link

| Variable | Default | Description |
|----------|---------|-------------|
| `PROBE_TYPE` | `jlink` | Probe backend: `jlink`, `openocd`, `blackmagic` |
| `JLINK_DEVICE` | `Unspecified` | Target device (e.g., `nRF52840_XXAA`, `STM32F407VG`) |
| `JLINK_INSTALL_DIR` | Auto-detect | Path to SEGGER J-Link installation |
| `JLINK_INTERFACE` | `SWD` | Debug interface: `SWD` or `JTAG` |
| `JLINK_SPEED` | `4000` | Connection speed in kHz |
| `JLINK_SERIAL` | | J-Link serial number (multi-probe) |
| `JLINK_GDB_PORT` | `2331` | GDB server port |
| `JLINK_RTT_PORT` | `19021` | RTT telnet port |
| `JLINK_RTT_ADDR` | Auto | Address of the RTT control block (your `_SEGGER_RTT` symbol). J-Link finds this by scanning RAM but never reports it back — supplying it is what lets RTT survive a target reset |
| `JLINK_RTOS_PLUGIN` | Unset | Path to a SEGGER RTOS plugin for task inspection |

### OpenOCD

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENOCD_BINARY` | `openocd` | Path to openocd binary |
| `OPENOCD_INTERFACE` | `interface/stlink.cfg` | Interface config file |
| `OPENOCD_TARGET` | `target/stm32f4x.cfg` | Target config file |
| `OPENOCD_GDB_PORT` | `3333` | GDB server port |
| `OPENOCD_TELNET_PORT` | `4444` | Telnet command port |

### Black Magic Probe

| Variable | Default | Description |
|----------|---------|-------------|
| `BMP_GDB_PATH` | `arm-none-eabi-gdb` | Path to GDB binary |
| `BMP_SERIAL_PORT` | `/dev/ttyACM0` | BMP serial port |
| `BMP_TARGET_INDEX` | `1` | Target index after scan |

## Contributing

Adding a new probe backend:

1. Create `src/probe/yourprobe.ts` implementing `ProbeBackend`
2. Add a case to `src/probe/factory.ts`
3. That's it — all 31 MCP tools work automatically

## License

MIT - see [LICENSE](LICENSE)

---

<p align="center">
  Built by <a href="https://github.com/thesprkfactory">The Sprk Factory</a>
</p>

### Reliable MMIO access

`read_memory` keeps byte-oriented RAM/Flash/RTT reads. For J-Link peripherals use:

```json
{"address":"0x58024444","width":32,"count":1,"includeRaw":true}
```

Pass this to `read_mmio`. It uses Commander `mem8/16/32` or connected, halted
GDB `monitor memU8/U16/U32`, validating success, addresses and exact length.
`count` is the number of items. An optional Commander `zone` selects a memory
zone; GDB rejects zones rather than switching transports. No reset, recovery or
automatic repeated MMIO samples are performed. Unsupported backends/widths fail
explicitly. SVD tools use the same layer and each register's width.

Results include `values`, `accessWidth`, `transport`, `commands`, `targetState`,
`confidence` and warnings. Raw responses are opt-in. Direct sample state and the
default MEM-AP path are unknown; Commander may halt where target access requires
it. GDB state is the last observed session state, not an independent measurement.
A multi-item read is not atomic. See [SEGGER Commander](https://kb.segger.com/J-Link_Commander)
and [GDB monitor commands](https://kb.segger.com/J-Link_GDB_Server).

For CPU comparison, supply `verify: true` and `snapshotAddress`, pointing to a
stable firmware-produced RAM array of packed little-endian values of the same
width/count. The tool reads MMIO once and compares the snapshot, without
executing target code. `snapshot-matched` qualifies agreement only; the caller
must establish freshness/coherence. Conflicts return `MMIO_READ_MISMATCH`.

The GD32H779 bench regression never flashes/resets; it explicitly connects GDB
and halts during its second phase. Run only on a board safe to halt, with the
reported firmware configuration (RCU_APB2EN bit4 set, USART0_CTL0=0x801D,
USART0_BAUD=0x14) and three stable CPU snapshot words:

```sh
npm run compile
npx tsc -p tsconfig.test.json
HIL_GD32H779=1 GD32_JLINK_DEVICE=GD32H779ZWT7 \
GD32_MMIO_SNAPSHOTS=0x20001000,0x20001004,0x20001008 \
node --test out-test/test/hil/s03-gd32h779-mmio.test.js
```

Replace device and RAM addresses with the actual board configuration. Existing
nRF52840 HIL suites flash/reset their fixture; run the GD32 file alone.
