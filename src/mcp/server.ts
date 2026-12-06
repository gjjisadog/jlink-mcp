import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ProbeBackend, ProbeErrorCode, MmioWidth, parseLittleEndian32 } from "../probe/backend";
import { packageVersion } from "../utils/version";
import { createProbeBackend, JLinkBackend, ProbeFactoryConfig } from "../probe/factory";
import { unlockMethod } from "../probe/unlock";
import { GDBClient, VARIABLE_PATH } from "../gdb/gdb-client";
import { WatchDashboard } from "../watch/dashboard";
import { RTTClient, ParsedLogLine } from "../rtt/rtt-client";
import { TelnetProxy } from "../telnet/telnet-proxy";
import { SvdRegistry, SvdRegister, decodeValue, formatDecoded } from "../svd";
import { ProcessManager } from "../utils/process-manager";
import { log } from "../utils/logger";

export class JLinkMcpServer {
  private server: McpServer;
  private processManager: ProcessManager;
  private probe: ProbeBackend;
  private gdb: GDBClient;
  private rttClient: RTTClient;
  private telnetProxy: TelnetProxy;
  private svd: SvdRegistry;
  private dashboard: WatchDashboard;
  private programmingQueue: Promise<unknown> = Promise.resolve();

  constructor(probeConfig?: ProbeFactoryConfig, rttPort?: number, telnetConfig?: { listenPort?: number; sourceHost?: string; sourcePort?: number }, gdbPath?: string, svdPath?: string) {
    this.processManager = new ProcessManager();
    this.probe = createProbeBackend(
      probeConfig || { type: "jlink" },
      this.processManager
    );

    this.gdb = new GDBClient(gdbPath || "arm-none-eabi-gdb");
    this.svd = new SvdRegistry(svdPath);
    this.dashboard = new WatchDashboard(this.gdb, this.probe, () => this.svd);
    // Let the probe backend route CPU-control and read commands through
    // the GDB session when it's connected, instead of spawning a
    // competing probe-CLI process that would evict the GDB server.
    this.probe.setGdbBridge(this.gdb);
    const effectiveRttPort = rttPort ?? this.probe.getRTTPort();
    this.rttClient = new RTTClient("localhost", effectiveRttPort > 0 ? effectiveRttPort : 19021);
    this.telnetProxy = new TelnetProxy(
      telnetConfig?.listenPort ?? 19400,
      telnetConfig?.sourceHost ?? "localhost",
      telnetConfig?.sourcePort ?? (effectiveRttPort > 0 ? effectiveRttPort : 19021)
    );

    this.server = new McpServer({
      name: "jlink-mcp",
      version: packageVersion(),
    });

    this.registerTools();
    this.registerResources();
    this.registerPrompts();
  }

  /**
   * Returns an MCP error response if device is not configured, or null if OK.
   * Call at the top of any tool handler that talks to hardware.
   */
  private async requireDevice(): Promise<{ isError: true; content: [{ type: "text"; text: string }] } | null> {
    if (!this.probe.isDeviceConfigured()) {
      return {
        isError: true,
        content: [{
          type: "text",
          // Points at the tool that answers this rather than listing six part
          // numbers and hoping one of them is the reader's board. Guessing is
          // the thing that fails like broken hardware.
          text: `ERROR: No target device configured for ${this.probe.displayName}.\n\n` +
            `Find the exact name, then set it:\n` +
            `1. search_devices { query: "stm32f4" } — searches every device this probe supports\n` +
            `2. set_device with the name exactly as it comes back\n\n` +
            `check_setup reports everything else that needs doing.`,
        }],
      };
    }
    if (this.probe instanceof JLinkBackend) {
      const error = await this.probe.checkDevice(this.probe.getDeviceName());
      if (error) return { isError: true, content: [{ type: "text", text: error }] };
    }
    return null;
  }

  private registerTools(): void {
    const probe = this.probe;

    // ═══════════════════════════════════════════════════════════════
    // DEVICE CONFIGURATION (always available, even without device set)
    // ═══════════════════════════════════════════════════════════════

    this.server.tool(
      "list_devices",
      "Scan for connected PROBES — the debuggers plugged into this machine, not target chips. Despite the name it does not list target devices; use search_devices for those. Shows probe serial numbers and whether one is reachable.",
      {},
      async () => {
        const result = await probe.listDevices();
        const sn = probe.getSerialNumber();
        const lines = [
          `Probe: ${probe.displayName}`,
          `Currently configured device: ${probe.getDeviceName()}`,
          `Device configured: ${probe.isDeviceConfigured() ? "Yes" : "NO - use set_device to configure"}`,
          `Configured probe serial: ${sn || "Not set (auto-connect if single probe)"}`,
          "",
          "--- Scan Results ---",
          result.output || result.rawOutput || "(no output)",
        ];
        return { content: [{ type: "text", text: lines.join("\n") }] };
      }
    );

    this.server.tool(
      "check_setup",
      "Check that everything needed to debug is in place: the probe software, a connected probe, a target " +
      "device name, and the optional files that make output readable. Run this first when anything fails, " +
      "or when starting on a machine for the first time.",
      {},
      async () => {
        const lines: string[] = [];
        let blocked = false;

        // Ordered so the first failure is the one that actually blocks. A
        // missing SVD matters far less than a missing J-Link install, and a
        // report that leads with the trivia buries the answer.
        const install = probe.checkInstallation();
        lines.push(install.ok
          ? `OK    probe software — ${install.detail}`
          : `BLOCK probe software — ${install.detail}\n      ${install.suggestedAction ?? ""}`);
        blocked ||= !install.ok;

        if (install.ok) {
          const scan = await probe.listDevices();

          // Require either the success connection line or probe enumeration entries (ShowEmuList)
          const hasOk = /connecting to j-link\b[^\n]*?O\.K\./i.test(scan.rawOutput || scan.output);
          const hasProbes = /j-link\[\d+\]/i.test(scan.rawOutput || scan.output);
          const found = hasOk || hasProbes;
          const why = (scan.rawOutput || scan.output).split("\n")
            .find((l) => /fail|error|cannot/i.test(l))?.trim();

          if (found) {
            const probeMatches = (scan.output || scan.rawOutput).match(/j-link\[\d+\]/gi);
            const count = probeMatches ? probeMatches.length : 1;
            const sn = probe.getSerialNumber();
            if (count > 1 && !sn) {
              lines.push(`BLOCK probe — ${count} probes detected. Select target probe with set_serial_number.`);
              blocked = true;
            } else if (sn) {
              lines.push(`OK    probe — connected (serial: ${sn})`);
            } else {
              lines.push(`OK    probe — connected`);
            }
          } else {
            lines.push(`BLOCK probe — none detected${why ? ` (${why})` : ""}. Check the USB cable, and that no ` +
              `other tool holds it — a J-Link serves one client at a time.`);
            blocked = true;
          }
        }

        const device = probe.getDeviceName();
        const haveDevice = probe.isDeviceConfigured();
        const deviceError = haveDevice && install.ok && probe instanceof JLinkBackend
          ? await probe.checkDevice(device)
          : undefined;
        lines.push(deviceError ? `BLOCK target device — ${deviceError}` : haveDevice
          ? `OK    target device — ${device}`
          : `BLOCK target device — not set. Find the exact name with search_devices, then set_device. ` +
            `The name must match exactly; a wrong one fails like broken hardware.`);
        blocked ||= !haveDevice || !!deviceError;

        // Not blocking. These cost you readable output, not a working session.
        const svdWhy = this.svd.unavailableReason();
        lines.push(svdWhy
          ? `note  SVD — not loaded, so peripheral reads stay raw hex. Set SVD_PATH to a CMSIS-SVD file.`
          : `OK    SVD — loaded`);
        lines.push(probe.getRttControlBlockAddress() === undefined
          ? `note  JLINK_RTT_ADDR — not set, so RTT cannot be recovered after a reset or flash.`
          : `OK    JLINK_RTT_ADDR — set`);
        lines.push(`note  ELF — load one with gdb_load for named backtraces; nothing to check until you do.`);

        return { content: [{ type: "text", text:
          (blocked ? "Not ready to debug yet.\n\n" : "Ready to debug.\n\n") + lines.join("\n") }] };
      }
    );

    this.server.tool(
      "set_svd_path",
      "Point the server at a CMSIS-SVD file for the target at runtime, so peripheral reads come back " +
      "with named fields and decoded values instead of raw hex. Mirrors set_device — you do not have to " +
      "restart with SVD_PATH set.",
      { path: z.string().describe("Path to a .svd or .svd.gz file for this exact part") },
      async ({ path: svdPath }) => {
        // Replacing the registry rather than mutating it, so a bad path
        // cannot half-apply and leave the old file's peripherals answering
        // for the new one.
        const candidate = new SvdRegistry(svdPath);
        const why = candidate.unavailableReason();
        if (why) {
          return { content: [{ type: "text", text: `Not loaded: ${why}` }] };
        }
        this.svd = candidate;
        const d = candidate.getDevice();
        return { content: [{ type: "text", text:
          `SVD loaded from ${svdPath}: ${d?.name ?? "unknown device"}, ${d?.peripherals.length ?? 0} peripherals. ` +
          `read_peripheral and decode_register will now name fields.` }] };
      }
    );

    this.server.tool(
      "set_rtt_address",
      "Tell the server where the firmware's RTT control block is (its _SEGGER_RTT symbol), at runtime. " +
      "Without it RTT cannot be recovered after a reset or flash, and a stopped stream is " +
      "indistinguishable from a quiet device. Mirrors set_device.",
      { address: z.string().describe("Hex address of _SEGGER_RTT, e.g. '0x20002050'") },
      async ({ address }) => {
        const addr = parseInt(address, 16);
        if (!Number.isFinite(addr) || addr <= 0) {
          return { content: [{ type: "text", text: `Not a usable address: ${JSON.stringify(address)}` }] };
        }
        this.probe.setRttControlBlockAddress(addr);
        return { content: [{ type: "text", text:
          `RTT control block set to 0x${addr.toString(16)}. Check it with rtt_status — if the ID does not ` +
          `read "SEGGER RTT" the address is wrong or the firmware has not initialised it yet.` }] };
      }
    );

    this.server.tool(
      "search_devices",
      "Search the device names this J-Link installation accepts, by part number, manufacturer, or core. " +
      "Use this before set_device instead of guessing a part number — the name must match exactly, and a " +
      "wrong one fails in a way that looks like broken hardware.",
      {
        query: z.string().describe("Substring of a part number, manufacturer, or core. E.g. 'stm32f407', 'nrf528', 'nordic', 'cortex-m33'"),
        limit: z.number().min(1).max(100).optional().describe("Maximum results (default 40)"),
      },
      async ({ query, limit }) => {
        if (!(probe instanceof JLinkBackend)) {
          return { content: [{ type: "text", text: `${probe.displayName} does not publish a device list.` }] };
        }
        const install = probe.checkInstallation();
        if (!install.ok) {
          return { isError: true, content: [{ type: "text", text: [install.detail, install.suggestedAction].join(" ") }] };
        }
        const all = await probe.listSupportedDevices();
        if (all.length === 0) {
          return { isError: true, content: [{ type: "text", text:
            `Could not read the device list. ${install.detail}. Check JLINK_INSTALL_DIR and restart the MCP server.` }] };
        }

        const q = query.trim().toLowerCase();
        const hits = all.filter((d) =>
          d.name.toLowerCase().includes(q) ||
          d.manufacturer.toLowerCase().includes(q) ||
          d.core.toLowerCase().includes(q));

        if (hits.length === 0) {
          const makers = [...new Set(all.map((d) => d.manufacturer))].sort();
          return { content: [{ type: "text", text:
            `No device matches ${JSON.stringify(query)} among ${all.length} supported devices.\n\n` +
            `Manufacturers: ${makers.join(", ")}` }] };
        }

        // Sizes disambiguate the variants that differ only in flash — an
        // STM32F407IE from an IG — which is exactly the choice a caller
        // working from a board silkscreen has to make.
        const kb = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)}K` : `${n}B`);
        const max = limit ?? 40;
        const shown = hits.slice(0, max).map((d) =>
          `${d.name}  (${d.manufacturer}, ${d.core}, flash ${kb(d.flashSize)}, ram ${kb(d.ramSize)})`);

        return { content: [{ type: "text", text:
          `${hits.length} match${hits.length === 1 ? "" : "es"}` +
          (hits.length > max ? `, first ${max}` : "") + `:\n` + shown.join("\n") +
          `\n\nPass one of these to set_device exactly as written.` }] };
      }
    );

    this.server.tool(
      "set_device",
      "Set the target device name at runtime. Required before any debugging commands will work. " +
      "The name must match J-Link's exactly — use search_devices to find it rather than guessing a part " +
      "number. Examples: 'nRF52840_XXAA', 'nRF5340_xxAA_APP', 'STM32F407VG', 'STM32L476RG'.",
      {
        device: z.string().describe("Target device name (e.g., 'nRF52840_XXAA', 'STM32F407VG')"),
      },
      async ({ device }) => this.queueProgramming(async () => {
        if (probe instanceof JLinkBackend) {
          device = device.trim();
          const error = await probe.checkDevice(device);
          if (error) return { isError: true, content: [{ type: "text", text: error }] };
        }
        probe.setDevice(device);
        return { content: [{ type: "text", text: `Device set to "${device}".` }] };
      })
    );

    this.server.tool(
      "set_serial_number",
      "Set the debug probe serial number at runtime. Required when multiple probes are connected to select which one to communicate with. Run list_devices to see connected serial numbers.",
      {
        serialNumber: z.string().describe("Probe serial number from list_devices (e.g. '776287991'), or empty string to clear"),
      },
      async ({ serialNumber }) => this.queueProgramming(async () => {
        const sn = serialNumber.trim();
        probe.setSerialNumber(sn || undefined);
        return { content: [{ type: "text", text: sn
          ? `Probe serial number set to "${sn}". Subsequent operations will target this probe.`
          : "Probe serial number cleared. Probe will auto-select if only one is connected." }] };
      })
    );

    // ═══════════════════════════════════════════════════════════════
    // COMPOSITE / WORKFLOW TOOLS
    // ═══════════════════════════════════════════════════════════════

    this.server.tool(
      "start_debug_session",
      `One-call setup: starts GDB server via ${probe.displayName}, connects RTT (if supported), waits for initial output. This is the recommended first tool to call. If no device is configured, use list_devices and set_device first.`,
      {},
      async () => {
        const guard = await this.requireDevice();
        if (guard) return guard;
        await this.ensureGdbSession();
        const steps: string[] = [];

        if (!probe.isGDBServerRunning()) {
          const gdbResult = await probe.startGDBServer();
          steps.push(gdbResult.success ? `GDB Server: started (${probe.displayName})` : `GDB Server: ${gdbResult.message}`);
          if (!gdbResult.success) return { isError: true, content: [{ type: "text", text: steps.join("\n") }] };
          if (!(probe instanceof JLinkBackend)) await sleep(2000);
        } else {
          steps.push("GDB Server: already running");
        }

        // The GDB server halts the core when it attaches. Leaving it that way
        // makes this tool stop the user's firmware and then report "No RTT
        // output yet" — which reads as RTT being broken rather than as the
        // target having been stopped by the very call meant to start observing
        // it. Resume before connecting RTT, and say so.
        //
        // Order matters as well as the act: the probe locates the RTT control
        // block by scanning RAM when RTT connects, and firmware that sets that
        // block up at boot must have reached that point first. Connect too
        // early and the scan finds nothing and is never retried.
        // Resume happens inside connectRttToRunningTarget below, which owns
        // the ordering both this tool and the flash restore path need.

        if (probe.supportsRTT() && !this.rttClient.isConnected()) {
          try {
            this.rttClient.clearBuffer(); // Clear stale buffers from previous sessions
            const { resumed: didResume } = await this.connectRttToRunningTarget();
            steps.push(didResume
              ? "Target: resumed (the GDB server halts the core when it attaches)"
              : "Target: could not resume — RTT may stay silent");
            probe.rttConnected = true;
            steps.push(`RTT: connected (port ${probe.getRTTPort()})`);
            await sleep(1500);
          } catch (err) {
            probe.rttConnected = false;
            steps.push(`RTT: failed - ${err instanceof Error ? err.message : String(err)}`);
          }
        } else if (!probe.supportsRTT()) {
          steps.push(`RTT: not supported by ${probe.displayName}`);
        } else {
          steps.push("RTT: already connected");
        }

        const lines = this.rttClient.getLines(100);
        if (lines.length > 0) {
          steps.push(`\n--- Device Output (${lines.length} lines) ---`);
          steps.push(lines.join("\n"));
        } else {
          steps.push(
            "\nNo RTT output yet. If the target logs over RTT: check it is running, and " +
            "note the probe locates the RTT control block by scanning RAM at connect time — " +
            "firmware that initialises that block at boot must have reached that point first."
          );
        }

        // What this session is missing, once, at the moment it starts. Only
        // the absent ones are listed; a fully configured session sees none of
        // this.
        const missing: string[] = [];
        if (this.svdMissing) missing.push("SVD — peripheral reads stay raw hex; set SVD_PATH");
        if (this.probe.getRttControlBlockAddress() === undefined && this.probe.supportsRTT()) {
          missing.push("JLINK_RTT_ADDR — RTT cannot be recovered after a reset or flash");
        }
        missing.push('ELF — backtraces show ??; gdb_load { elfFile: "..." }');
        steps.push(`\nNot loaded: ${missing.join(" · ")}`);

        return { content: [{ type: "text", text: steps.join("\n") }] };
      }
    );

    this.server.tool(
      "snapshot",
      "Capture complete device state: CPU registers (compact), fault status, recent RTT output, and stack dump.",
      { rttLines: z.number().min(0).max(200).optional().describe("RTT lines to include (default 30)") },
      async ({ rttLines }) => {
        const guard = await this.requireDevice();
        if (guard) return guard;
        await this.ensureGdbSession();
        const sections: string[] = [];

        const regResult = await probe.readAllRegisters();
        const regs = probe.parseRegisters(regResult.rawOutput);
        if (regs) {
          sections.push("## Registers");
          sections.push(probe.formatRegistersCompact(regs));
        } else {
          sections.push("## Registers\n" + (regResult.output || "Failed to read"));
        }

        const faultData = await probe.readFaultRegisters();
        sections.push("\n## Fault Status");
        sections.push(faultData.decoded);

        if (regs?.["SP"]) {
          const sp = parseInt(regs["SP"], 16);
          if (!isNaN(sp) && sp > 0) {
            const stackResult = await probe.readMemory(sp, 64);
            const stackDump = probe.parseMemoryDump(stackResult.rawOutput);
            if (stackDump.length > 0) {
              sections.push("\n## Stack (64 bytes from SP)");
              sections.push(stackDump.map((d) => `${d.address}: ${d.hex}  ${d.ascii}`).join("\n"));
            }
          }
        }

        // `0` means zero. It used to reach getLines as a falsy count and come
        // back as the entire ring buffer — one call returned 495 KB and 6069
        // lines, which without a harness spilling it to a file ends a session
        // outright. The schema allows 0 and there is only one thing it can
        // reasonably mean.
        const want = rttLines ?? 30;
        const lines = want === 0 ? [] : this.rttClient.getLines(want);
        if (lines.length > 0) {
          sections.push(`\n## RTT Output (last ${lines.length} lines)`);
          sections.push(lines.join("\n"));
        }

        return { content: [{ type: "text", text: sections.join("\n") }] };
      }
    );

    this.server.tool(
      "diagnose_crash",
      "Halt and decode ARM Cortex-M faults, recover the exception frame, and map its stacked PC to source when the matching debug ELF is loaded.",
      {},
      async () => {
        const guard = await this.requireDevice();
        if (guard) return guard;
        await this.ensureGdbSession();
        const sections: string[] = ["## Crash Diagnosis"];

        // Halt before reading anything. A crashed target is usually spinning
        // in its fault handler, which a synchronous remote counts as running
        // — so every read gets refused and the diagnosis comes back empty,
        // decoding as "No faults detected" on a board that has plainly
        // crashed. Diagnosing a crash means stopping the CPU; that is not a
        // side effect to avoid, it is the prerequisite.
        // Halting is necessary — a running target refuses every read below —
        // but leaving the core stopped without saying so is how a later
        // rtt_status came to report "nothing pending... Silence here is a
        // quiet device" about a CPU this tool had stopped. Say it, and say it
        // at the top where it will be read.
        const halted = await probe.halt();
        if (halted.success) {
          sections.push("The target is now HALTED — this tool stopped it to read. Call resume when done.");
        } else {
          sections.push(`(warning: could not halt the target — readings may be incomplete)`);
        }

        const regResult = await probe.readAllRegisters();
        const regs = regResult.success ? probe.parseRegisters(regResult.rawOutput) : null;
        if (regs) {
          sections.push("\n### CPU State");
          sections.push(probe.formatRegistersCompact(regs));
          const ipsr = regs["IPSR"];
          if (parseInt(ipsr, 16) > 0) {
            sections.push(`\n⚠ CPU is in exception handler (IPSR=${ipsr})`);
          }
        }

        const faultData = await probe.readFaultRegisters();

        // If the read failed, print no numbers at all.
        //
        // readFaultRegisters already returns a clear warning in `decoded` when
        // it could not read — but this printed its zeroed `raw` struct two
        // lines above that warning, under a heading that looks authoritative:
        //
        //   ### Fault Registers
        //   CFSR=0x00000000 HFSR=0x00000000 ...
        //   ### Decoded Faults
        //   Could not read the fault registers — this is NOT a report that...
        //
        // Anything skimming reads the zeros as "no faults", which is the exact
        // failure this project's CLAUDE.md says it learned the hard way. The
        // warning was right there and the layout defeated it.
        if (faultData.result.success) {
          sections.push("\n### Fault Registers");
          sections.push(`CFSR=0x${faultData.raw.cfsr.toString(16).padStart(8, "0")} HFSR=0x${faultData.raw.hfsr.toString(16).padStart(8, "0")} DFSR=0x${faultData.raw.dfsr.toString(16).padStart(8, "0")} MMFAR=0x${faultData.raw.mmfar.toString(16).padStart(8, "0")} BFAR=0x${faultData.raw.bfar.toString(16).padStart(8, "0")}`);
          sections.push("\n### Decoded Faults");
        } else {
          sections.push("\n### Fault Registers — NOT READ");
        }
        sections.push(faultData.decoded);

        sections.push("\n### Exception Stack Frame");
        sections.push(halted.success && regs
          ? await this.describeExceptionFrame(regs, faultData.result.success ? faultData.raw.cfsr : undefined)
          : "Unavailable: could not halt the target or read its core registers.");

        const errLines = this.rttClient.search({ level: "err", count: 10 });
        const wrnLines = this.rttClient.search({ level: "wrn", count: 5 });
        if (errLines.length > 0 || wrnLines.length > 0) {
          sections.push("\n### Recent Errors/Warnings from RTT");
          for (const l of [...errLines, ...wrnLines]) {
            sections.push(`  [${l.level === "err" ? "ERR" : "WRN"}] ${l.module || "?"}: ${l.message}`);
          }
        }

        return { content: [{ type: "text", text: sections.join("\n") }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // DEVICE CONTROL
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("device_info",
      `Halt the target and read its registers via ${probe.displayName}. Returns the probe name and a compact register summary. Leaves the target HALTED — call resume when you are done.`,
      {},
      async () => {
        const guard = await this.requireDevice();
        if (guard) return guard;
        await this.ensureGdbSession();
        const result = await probe.getDeviceInfo();
        const regs = probe.parseRegisters(result.rawOutput);
        if (regs) {
          return { content: [{ type: "text", text: `Probe: ${probe.displayName}\n\n${probe.formatRegistersCompact(regs)}` }] };
        }
        return { content: [{ type: "text", text: result.output || result.rawOutput }] };
      }
    );

    this.server.tool("halt", "Halt the target CPU", {},
      async () => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.halt();
        return { content: [{ type: "text", text: r.success ? "CPU halted" : `Failed: ${r.output}` }] };
      }
    );

    this.server.tool("resume", "Resume the target CPU", {},
      async () => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.resume();
        return { content: [{ type: "text", text: r.success ? "CPU resumed" : `Failed: ${r.output}` }] };
      }
    );

    this.server.tool("reset",
      "Reset the target device. Halting leaves the core stopped at the reset vector, " +
      "which is where you want it before flashing, or to watch startup run.",
      {
        halt: z.boolean().optional().describe("Halt at the reset vector after reset (default: false)"),
        strategy: z.number().optional().describe(
          "J-Link reset type. Omit to let J-Link pick the right one for the device, which is " +
          "what SEGGER recommends and is almost always correct. 0 = normal; 1 = core only, via " +
          "VECTRESET, leaving peripherals running; 2 = drive the reset pin, which fails if that " +
          "pin is not wired. See https://kb.segger.com/J-Link_Reset_Strategies"
        ),
      },
      async ({ halt, strategy }) => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.reset(halt ?? false, strategy);
        // `r.output` is empty for a command the GDB client refused, so
        // reporting only that produced a bare "Failed: " with the reason
        // dropped. resultText falls back to the underlying error and its
        // suggested action.
        if (!r.success) {
          return { content: [{ type: "text", text: `Reset failed: ${JLinkMcpServer.resultText(r, "no reason reported")}` }] };
        }

        // A reset does not stop the target logging, but it does stop the probe
        // collecting — measured across a reset, the target's write pointer
        // advanced 582 -> 802 while the host's read pointer stayed at 0. Left
        // alone, every later rtt_read reports "No RTT output yet", which reads
        // exactly like a quiet target.
        let rttNote = "";
        if (probe.rttConnected) {
          const restarted = await probe.restartRTT();
          rttNote = restarted.ok ? " RTT collection restarted." : ` RTT: ${restarted.detail}`;
        }

        return { content: [{ type: "text", text:
          `Device reset${halt ? " (halted at the reset vector)" : " (running)"}.${rttNote}` }] };
      }
    );

    this.server.tool("step", "Step one CPU instruction",
      {},
      async () => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.step();
        const regs = probe.parseRegisters(r.rawOutput);
        if (regs) return { content: [{ type: "text", text: `Stepped. PC=${regs["PC"] || "?"} LR=${regs["LR"] || "?"} SP=${regs["SP"] || "?"}` }] };
        return { content: [{ type: "text", text: r.output }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // MEMORY
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("read_memory",
      "Read memory from the target as a hex dump. Direct J-Link reads attach without target initialization or reset retries. An active GDB session requires a halted target.",
      {
        address: z.string().describe("Hex address (e.g., '0x20000000')"),
        length: z.number().min(1).max(4096).describe("Bytes to read (max 4096)"),
      },
      async ({ address, length }) => {
        const g = await this.requireDevice(); if (g) return g;
        const addr = parseInt(address, 16);
        if (isNaN(addr)) return { content: [{ type: "text", text: "Error: invalid hex address" }] };
        if (!(probe instanceof JLinkBackend)) await this.ensureGdbSession();
        const r = await probe.readMemory(addr, length);
        const dump = r.success ? probe.parseMemoryDump(r.rawOutput) : [];
        if (dump.length > 0) return { content: [{ type: "text", text: dump.map((d) => `${d.address}: ${d.hex}  ${d.ascii}`).join("\n") }] };
        return { isError: true, content: [{ type: "text", text: JLinkMcpServer.resultText(r, "Could not read memory") }] };
      }
    );

    this.server.tool("read_mmio",
      "Read MMIO using explicit 8/16/32-bit accesses. Never resets, retries or connects GDB. Direct J-Link may halt if the target requires it. verify compares a user-provided firmware RAM snapshot without repeating the MMIO read; snapshot freshness must be checked separately.",
      {
        address: z.string().regex(/^(?:0x)?[0-9a-fA-F]{1,8}$/),
        width: z.union([z.literal(8), z.literal(16), z.literal(32)]),
        count: z.number().int().min(1).max(4096).default(1),
        verify: z.boolean().default(false),
        snapshotAddress: z.string().regex(/^(?:0x)?[0-9a-fA-F]{1,8}$/).optional()
          .describe("Address of firmware-produced packed little-endian RAM values in the same order and width. Firmware must make the snapshot stable and fresh."),
        includeRaw: z.boolean().default(false),
        zone: z.string().optional(),
      },
      async ({ address, width, count = 1, verify = false, snapshotAddress, includeRaw = false, zone }) => {
        const g = await this.requireDevice(); if (g) return g;
        // Validate snapshot parameters before any potentially destructive register read.
        const addr = parseInt(address, 16);
        const snapshot = snapshotAddress === undefined ? undefined : parseInt(snapshotAddress, 16);
        const length = count * width / 8;
        if (!/^(?:0x)?[0-9a-f]{1,8}$/i.test(address) || (verify &&
            (snapshot === undefined || !Number.isInteger(snapshot) || snapshot % (width / 8) !== 0 ||
             snapshot + length > 0x100000000 || (snapshot < addr + length && snapshot + length > addr))))
          return { isError: true, content: [{ type: "text", text: "verify requires a valid, nonoverlapping firmware RAM snapshotAddress." }] };
        const r = await probe.readMmio(addr, width, count, zone);
        let cpuValues: string[] | undefined;
        let snapshotRaw: string | undefined;
        if (r.success && verify) {
          const raw = probe instanceof JLinkBackend
            ? await probe.readSnapshot(snapshot!, length)
            : await probe.readMemory(snapshot!, length);
          snapshotRaw = raw.rawOutput;
          const checked = probe.validateMemoryRead(raw, snapshot!, length);
          if (!checked.success) {
            r.success = false;
            r.errorCode = checked.errorCode;
            r.error = "CPU snapshot read failed: " + checked.error;
          } else {
            cpuValues = [];
            for (let i = 0; i < checked.bytes.length; i += width / 8)
              cpuValues.push("0x" + checked.bytes.slice(i, i + width / 8).reverse().join("").toLowerCase());
            if (cpuValues.some((value, i) => value !== r.values[i])) {
              r.success = false;
              r.confidence = "conflicting";
              r.errorCode = ProbeErrorCode.MMIO_READ_MISMATCH;
              r.error = "Probe values conflict with the firmware snapshot; check snapshot freshness and sampling times before changing firmware.";
            } else r.confidence = "snapshot-matched";
            r.warning += " Firmware snapshot freshness and coherence are caller-provided, not independently verified.";
          }
        }
        const { rawOutput, output, ...data } = r;
        const response = { ...data, value: count === 1 && r.success ? r.values[0] : undefined,
          cpuValues, probeValue: count === 1 && r.confidence === "conflicting" ? r.values[0] : undefined,
          cpuValue: count === 1 ? cpuValues?.[0] : undefined, snapshotAddress: verify ? snapshotAddress : undefined,
          rawOutput: includeRaw ? rawOutput : undefined, snapshotRaw: includeRaw ? snapshotRaw : undefined };
        return { isError: !r.success, content: [{ type: "text", text: JSON.stringify(response, null, 2) }] };
      }
    );

    this.server.tool("write_memory", "Write a 32-bit value to memory",
      {
        address: z.string().describe("Hex address"),
        value: z.string().describe("Hex value (e.g., '0xDEADBEEF')"),
      },
      async ({ address, value }) => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const addr = parseInt(address, 16), val = parseInt(value, 16);
        if (isNaN(addr) || isNaN(val)) return { content: [{ type: "text", text: "Error: invalid hex" }] };
        const r = await probe.writeMemory(addr, val);
        return { content: [{ type: "text", text: r.success ? `Wrote 0x${val.toString(16)} to 0x${addr.toString(16)}` : `Failed: ${r.output}` }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // REGISTERS
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("read_registers", "Read all CPU registers (compact format, FP only if non-zero).", {},
      async () => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.readAllRegisters();
        const regs = probe.parseRegisters(r.rawOutput);
        if (regs) return { content: [{ type: "text", text: probe.formatRegistersCompact(regs) }] };
        return { content: [{ type: "text", text: r.output }] };
      }
    );

    this.server.tool("read_register", "Read a specific CPU register by name",
      { register: z.string().describe("Register name (e.g., 'PC', 'SP', 'R0')") },
      async ({ register }) => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.readRegister(register);
        return { content: [{ type: "text", text: JLinkMcpServer.resultText(r, "Could not read register") }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // FLASH
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("unlock_support", "Look up a configured or named target's recovery method without connecting to the target.",
      { device: z.string().optional().describe("Exact J-Link device name (defaults to configured target)") },
      async ({ device }) => {
        const name = device?.trim() || probe.getDeviceName();
        if (probe instanceof JLinkBackend && /^unspecified$/i.test(name)) {
          return { content: [{ type: "text", text: "Supply an exact device name from search_devices. Recovery routes cover selected STM32, GD32, AT32, nRF52840, LM3S, Kinetis, EFM32G and LPC5460x parts." }] };
        }
        const method = probe instanceof JLinkBackend ? unlockMethod(name) : undefined;
        const invalid = method && probe instanceof JLinkBackend ? await probe.checkDevice(name) : undefined;
        const text = invalid || (method ? `${name}: ${method.tool} (${method.family}). Recovery may mass erase flash and reset option bytes.`
          : `No supported recovery method for ${name} on ${probe.displayName}.`);
        return { content: [{ type: "text", text }] };
      });

    this.server.tool("unlock_target", "Recover a J-Link target. The dedicated Commander unlock can erase even an accessible target. May erase all firmware, settings and option bytes. Obtain explicit user consent for this device.",
      { confirmMassErase: z.literal(true).describe("User authorizes erasing this target for this call") },
      async ({ confirmMassErase }) => {
        if (confirmMassErase !== true) return { isError: true, content: [{ type: "text", text: "Mass erase consent is required." }] };
        return this.runUnlock();
      });

    this.server.tool("flash", "Flash firmware to the target device",
      {
        filePath: z.string().describe("Path to firmware file (.hex, .bin, .elf)"),
        baseAddress: z.string().optional().describe("Base address for .bin files (hex)"),
        allowMassErase: z.boolean().optional().describe("With the user's explicit consent, recover a protected J-Link target once before flashing. May erase all data and reset option bytes. Default false."),
      },
      async ({ filePath, baseAddress, allowMassErase }) => {
        if (allowMassErase === true) {
          if (baseAddress !== undefined && !/^(?:0x)?[0-9a-f]{1,8}$/i.test(baseAddress)) {
            return { isError: true, content: [{ type: "text", text: "Expected a 32-bit hexadecimal baseAddress." }] };
          }
          return this.runUnlock({ filePath, baseAddress: baseAddress === undefined ? undefined : parseInt(baseAddress, 16) });
        }
        const g = await this.requireDevice(); if (g) return g;
        const addr = baseAddress ? parseInt(baseAddress, 16) : undefined;
        const result = await this.queueProgramming(() => this.withGdbSessionRestored("flashing", async () => {
          const r = await probe.flash(filePath, addr);
          return { success: r.success, text: r.success ? `Flashed ${filePath}` : `Flash failed: ${JLinkMcpServer.resultText(r, "unknown error")}` };
        }));
        return { isError: !result.success || undefined, content: [{ type: "text", text: result.text }] };
      }
    );

    this.server.tool("erase", "Erase target flash memory", {},
      async () => {
        const g = await this.requireDevice(); if (g) return g;
        const result = await this.queueProgramming(() => this.withGdbSessionRestored("erasing", async () => {
          const r = await probe.erase();
          return { success: r.success, text: r.success ? "Chip erased" : `Erase failed: ${JLinkMcpServer.resultText(r, "unknown error")}` };
        }));
        return { isError: !result.success || undefined, content: [{ type: "text", text: result.text }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // PERIPHERALS (CMSIS-SVD)
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("list_peripherals",
      "List the target's peripherals and base addresses, from its CMSIS-SVD description. Requires an SVD file to be configured.",
      { filter: z.string().optional().describe("Case-insensitive substring, e.g. 'uart' or 'timer'") },
      async ({ filter }) => {
        const why = this.svd.unavailableReason();
        if (why) return { content: [{ type: "text", text: why + this.hint("svd",
          "Set SVD_PATH (or jlinkMcp.svdPath) to a CMSIS-SVD file for this part to get named fields and decoded values.") }] };
        const list = this.svd.listPeripherals(filter);
        if (list.length === 0) {
          // Say what is there. A bare "no match" leaves the caller guessing at
          // the vocabulary of a part it has never seen, and the guess it makes
          // is usually the datasheet's name rather than the SVD's — a chip
          // whose I2C blocks are called TWIM will never answer to "i2c".
          const all = this.svd.listPeripherals().map((p) => p.name);
          const shown = all.slice(0, 60).join(", ");
          return { content: [{ type: "text", text:
            `No peripherals match ${JSON.stringify(filter)}.\n\n` +
            `This part has ${all.length}: ${shown}${all.length > 60 ? ", ..." : ""}` }] };
        }
        const dev = this.svd.getDevice();
        const lines = list.map((p) =>
          `0x${p.baseAddress.toString(16).toUpperCase().padStart(8, "0")}  ${p.name.padEnd(16)} ${p.registers.length} registers` +
          (p.description ? `  — ${p.description.replace(/\s+/g, " ").slice(0, 60)}` : ""));
        return { content: [{ type: "text", text: `${dev?.name ?? "device"}: ${list.length} peripherals\n\n${lines.join("\n")}` }] };
      }
    );

    this.server.tool("describe_register",
      "Describe a peripheral register's address, width, access, reset value and named fields from SVD. Does not read or halt the target; works without a probe.",
      {
        peripheral: z.string().describe("Peripheral name, e.g. 'UARTE0'"),
        register: z.string().describe("Register name, including cluster or array suffix if needed, e.g. 'ENABLE' or 'INFO.PART'"),
      },
      async ({ peripheral, register }) => {
        const why = this.svd.unavailableReason();
        if (why) return { isError: true, content: [{ type: "text", text: `${why} Use set_svd_path to load the target's SVD.` }] };
        const reg = this.svd.findRegister(peripheral, register);
        if (!reg) return { isError: true, content: [{ type: "text", text:
          `No register ${peripheral}.${register}. Use list_peripherals; matching registers: ${this.svd.suggestRegisters(peripheral, register).join(", ") || "none"}.` }] };
        const hex = (n: number) => `0x${n.toString(16).toUpperCase().padStart(8, "0")}`;
        return { content: [{ type: "text", text: JSON.stringify({
          peripheral, register: reg.name, address: hex(reg.address), size: reg.size,
          access: reg.access ?? null, resetValue: reg.resetValue === undefined ? null : hex(reg.resetValue),
          description: reg.description ?? null, fields: reg.fields,
        }, null, 2) }] };
      }
    );

    this.server.tool("read_peripheral",
      "Read every register of a peripheral from the target and decode each one's bit fields by name. This is read_memory plus the meaning of what was read.",
      {
        peripheral: z.string().describe("Peripheral name, e.g. 'FICR', 'UARTE0'"),
        registers: z.array(z.string()).optional().describe("Only these registers (default: all readable ones)"),
      },
      async ({ peripheral, registers }) => {
        const why = this.svd.unavailableReason();
        if (why) return { content: [{ type: "text", text: why + this.hint("svd",
          "Set SVD_PATH (or jlinkMcp.svdPath) to a CMSIS-SVD file for this part to get named fields and decoded values.") }] };
        const g = await this.requireDevice(); if (g) return g;

        const p = this.svd.findPeripheral(peripheral);
        if (!p) {
          const near = this.svd.listPeripherals(peripheral).slice(0, 8).map((x) => x.name);
          return { content: [{ type: "text", text: `No peripheral named ${JSON.stringify(peripheral)}.` +
            (near.length ? ` Did you mean: ${near.join(", ")}?` : " Use list_peripherals.") }] };
        }

        // Write-only registers (Nordic's TASKS_*) read as garbage and would be
        // decoded into confident nonsense, so they are skipped rather than
        // reported. Reading every register of a large peripheral is also slow;
        // the `registers` argument exists for that.
        let chosen = p.registers.filter((r) => !/^write-only$/i.test(r.access ?? ""));
        if (registers?.length) {
          const want = new Set(registers.map((r) => r.toLowerCase()));
          chosen = chosen.filter((r) => want.has(r.name.toLowerCase()) || want.has(r.name.toLowerCase().split(".").pop()!));
        }
        if (chosen.length === 0) {
          return { content: [{ type: "text", text: `No readable registers matched in ${p.name}.` }] };
        }
        const MAX = 48;
        const truncated = chosen.length > MAX;
        chosen = chosen.slice(0, MAX);

        const out: string[] = [`${p.name} @ 0x${p.baseAddress.toString(16).toUpperCase().padStart(8, "0")}`];
        const sampled = await this.readPeripheralRegisters(chosen);
        out.push(...sampled.lines);
        if (truncated) out.push(`\n(showing first ${MAX} registers; pass \`registers\` to narrow)`);
        return { isError: sampled.failed, content: [{ type: "text", text: out.join("\n") }] };
      }
    );

    this.server.tool("decode_register",
      "Decode a value into named bit fields using the target's SVD. Reads from the device unless a value is supplied — useful for interpreting a number you already have.",
      {
        peripheral: z.string().describe("Peripheral name, e.g. 'UARTE0'"),
        register: z.string().describe("Register name, e.g. 'ENABLE' or 'INFO.PART'"),
        value: z.string().optional().describe("Hex value to decode instead of reading the device"),
      },
      async ({ peripheral, register, value }) => {
        const why = this.svd.unavailableReason();
        if (why) return { content: [{ type: "text", text: why + this.hint("svd",
          "Set SVD_PATH (or jlinkMcp.svdPath) to a CMSIS-SVD file for this part to get named fields and decoded values.") }] };

        const reg = this.svd.findRegister(peripheral, register);
        if (!reg) {
          const near = this.svd.suggestRegisters(peripheral, register);
          return { content: [{ type: "text", text: `${peripheral} has no register ${JSON.stringify(register)}.` +
            (near.length ? ` Did you mean: ${near.join(", ")}?` : "") }] };
        }

        let v: number;
        if (value !== undefined) {
          const parsed = parseInt(value.replace(/^0x/i, ""), 16);
          if (isNaN(parsed)) return { content: [{ type: "text", text: `Not a hex value: ${value}` }] };
          v = parsed >>> 0;
        } else {
          const g = await this.requireDevice(); if (g) return g;
          if (/^write-only$/i.test(reg.access ?? ""))
            return { isError: true, content: [{ type: "text", text: `${reg.name} is write-only; no read performed.` }] };
          const r = await probe.readMmio(reg.address, reg.size as MmioWidth);
          if (!r.success) return { isError: true, content: [{ type: "text", text:
            `Could not read ${reg.name}: ${JLinkMcpServer.resultText(r, "no data")}` }] };
          v = Number(r.values[0]);
        }
        const text = formatDecoded(reg, v, decodeValue(reg, v)) +
          (value === undefined ? "\nConfidence: unverified debugger observation; sampling state/path may differ from CPU access." : "") +
          (reg.description ? `\n\n${reg.description.replace(/\s+/g, " ")}` : "");
        return { content: [{ type: "text", text }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // BREAKPOINTS
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("set_breakpoint", "Set a breakpoint by hex address or function name (exactly one). Function names require GDB with matching ELF symbols and a halted target.",
      {
        address: z.string().optional().describe("Hex address"),
        symbol: z.string().optional().describe("Function name, e.g. 'main' or 'HardFault_Handler'"),
      },
      async ({ address, symbol }) => {
        if ((address === undefined) === (symbol === undefined) ||
            (address !== undefined && !/^(?:0x)?[\da-f]{1,8}$/i.test(address)) ||
            (symbol !== undefined && !/^[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(symbol))) {
          return { isError: true, content: [{ type: "text", text: "Provide exactly one valid hex address or function name." }] };
        }
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        let addr = address === undefined ? undefined : parseInt(address, 16);
        if (symbol !== undefined) {
          if (!this.gdb.isConnected() || this.gdb.getStatus().targetState !== "halted") {
            return { isError: true, content: [{ type: "text", text: "Function breakpoints need a halted GDB session. Use gdb_connect, gdb_load and halt first." }] };
          }
          const location = await this.gdb.command(`info address ${symbol}`, 5000);
          const resolved = location.success ? location.output.match(/\b0x[\da-f]+\b/i)?.[0] : undefined;
          if (!resolved) return { isError: true, content: [{ type: "text", text:
            `Could not resolve ${symbol}: ${JLinkMcpServer.resultText(location, "no address; load the matching ELF with gdb_load")}` }] };
          addr = parseInt(resolved, 16);
        }
        if (addr === undefined) return { isError: true, content: [{ type: "text", text: "No breakpoint address resolved." }] };
        const r = await probe.setBreakpoint(addr);
        if (!r.success) {
          return { content: [{ type: "text", text: `Failed: ${JLinkMcpServer.resultText(r, "no reason reported")}` }] };
        }
        // Report where it landed, not where it was asked for. A breakpoint
        // set by file:line can resolve into the middle of a loop — someone
        // lost half an hour to one that hit 41 times per sweep instead of
        // once, because the stop report looks identical either way. GDB knows
        // the function and offset; ask it rather than making the caller
        // disassemble to find out.
        const where = await this.gdb.command(`info symbol 0x${addr.toString(16)}`, 5000);
        const resolved = where.success && where.output.trim() ? ` — ${where.output.trim()}` : "";
        // The probe's own transcript is not appended: this is a cooked tool,
        // and "Iterating through AP map to find AHB-AP" tells the caller
        // nothing they asked for. probe_command is where raw output belongs.
        return { content: [{ type: "text", text:
          `Breakpoint set at 0x${addr.toString(16)}${resolved}` }] };
      }
    );

    this.server.tool("set_watchpoint",
      "Create a hardware write watchpoint in a halted GDB session. Resume with gdb_command and use gdb_wait if needed. Delete it with gdb_command 'delete N'.",
      {
        name: z.string().min(1).max(256).optional().describe("Variable path such as state.error, with matching ELF symbols"),
        address: z.string().regex(/^0x[\da-f]{1,8}$/i).optional().describe("Hex memory address"),
        size: z.union([z.literal(1), z.literal(2), z.literal(4)]).optional().describe("Address watch size in bytes (default 4)"),
      },
      async ({ name, address, size }) => {
        if ((name === undefined) === (address === undefined) || (name !== undefined && (size !== undefined || !VARIABLE_PATH.test(name)))) {
          return { isError: true, content: [{ type: "text", text: "Provide a variable path or a hex address, with size only for an address." }] };
        }
        let expression = name;
        if (address !== undefined) {
          const width = size ?? 4;
          const location = Number(address);
          if (!/^0x[\da-f]{1,8}$/i.test(address) || location % width !== 0) {
            return { isError: true, content: [{ type: "text", text: "Provide a 32-bit hex address aligned to the watch size." }] };
          }
          const type = { 1: "unsigned char", 2: "unsigned short", 4: "unsigned int" }[width];
          expression = `*(${type} *)${address}`;
        }
        const result = await this.gdb.setWriteWatchpoint(expression!);
        return { isError: !result.success || undefined, content: [{ type: "text", text: result.success
          ? `${result.output}\nGDB will verify hardware insertion when execution resumes.`
          : JLinkMcpServer.resultText(result, "Could not set a hardware watchpoint.") }] };
      }
    );

    this.server.tool("clear_breakpoints",
      "Halt the target and clear all breakpoints, including stale Cortex-M debug comparators and watchpoints. Use resume to continue afterward.",
      {},
      async () => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const cleanup = await this.clearDebugState();
        return { isError: !cleanup.ok || undefined, content: [{ type: "text", text: cleanup.ok
          ? `${cleanup.detail}. Use resume to continue.`
          : `Breakpoint cleanup incomplete. ${cleanup.detail}` }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // GDB SERVER
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("gdb_server_start", `Start ${probe.displayName} GDB server`, {},
      async () => { const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession(); const r = await probe.startGDBServer(); return { isError: !r.success, content: [{ type: "text", text: r.message }] }; }
    );

    this.server.tool("gdb_server_stop", `Stop ${probe.displayName} GDB server and disconnect RTT`, {},
      async () => {
        const cleanup = this.gdb.isConnected() ? await this.clearDebugState() : undefined;
        this.rttClient.disconnect();
        probe.rttConnected = false;
        const r = probe.stopGDBServer();
        return { content: [{ type: "text", text: cleanup ? `${r.message}. ${cleanup.detail}` : r.message }] };
      }
    );

    this.server.tool("gdb_server_status", "Get GDB server, RTT, and telnet proxy status", {},
      async () => {
        const status = { probeState: probe.getStatus(), rtt: this.rttClient.getStats(), telnetProxy: this.telnetProxy.getStatus() };
        return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // GDB (source-level debugging)
    // ═══════════════════════════════════════════════════════════════

    this.server.tool(
      "gdb_connect",
      "Connect a GDB client to the running GDB server. Enables source-level debugging: backtraces, variable inspection, conditional breakpoints, stepping by source line. Optionally load an ELF file for symbol info.",
      {
        elfFile: z.string().optional().describe("Path to .elf file with debug symbols (enables source-level debugging)"),
        host: z.string().optional().describe("GDB server host (default: localhost)"),
        port: z.number().optional().describe("GDB server port (default: 2331)"),
      },
      async ({ elfFile, host, port }) => {
        // Auto-start GDB server if not running
        if (!probe.isGDBServerRunning()) {
          const g = await this.requireDevice(); if (g) return g;
          const startResult = await probe.startGDBServer();
          if (!startResult.success) return { isError: true, content: [{ type: "text", text: `Failed to start GDB server: ${startResult.message}` }] };
          if (!(probe instanceof JLinkBackend)) await sleep(2000); // Wait for server to bind port
        }
        const gdbPort = port ?? probe.getGDBServerStatus().gdbPort;
        const result = await this.gdb.connect(host ?? "localhost", gdbPort, elfFile);
        return { content: [{ type: "text", text: result.success ? result.output : `Failed: ${result.error || result.output}` }] };
      }
    );

    this.server.tool(
      "gdb_command",
      "Send any GDB command and get the response. For execution commands (continue, step, next, finish, until), blocks until the target stops or times out. If the target doesn't stop, use gdb_wait to poll. Examples: 'bt' (backtrace), 'info threads', 'print myVar', 'break main', 'continue', 'next', 'step', 'finish', 'info registers', 'x/10xw 0x20000000'",
      {
        command: z.string().describe("GDB command to execute"),
        timeout: z.number().optional().describe("Timeout in ms (default 15000 for run commands, 10000 otherwise)"),
      },
      async ({ command, timeout }) => {
        // Don't early-return if disconnected — gdb.command() will auto-reconnect
        const result = await this.gdb.command(command, timeout);
        let text = result.output;
        if (result.stopReason && result.stopReason !== "running") {
          text += `\n\nStopped: ${result.stopReason}`;
          text += await this.gdb.watchpointBacktrace(result);
        }
        if (result.error) text += `\nError: ${result.error}`;
        return { isError: !result.success || undefined, content: [{ type: "text", text: text || "(no output)" }] };
      }
    );

    this.server.tool(
      "gdb_wait",
      "Poll for target stop after a continue/step that timed out. Returns the stop reason (breakpoint hit, signal, finished stepping, etc.) when the target halts.",
      {
        timeout: z.number().optional().describe("How long to wait in ms (default 30000)"),
      },
      async ({ timeout }) => {
        if (!this.gdb.isConnected()) {
          return { content: [{ type: "text", text: "GDB not connected" }] };
        }
        const result = await this.gdb.wait(timeout ?? 30000);
        const text = result.stopReason === "running" ? "Target still running" :
          JLinkMcpServer.resultText(result, "No stop event") + await this.gdb.watchpointBacktrace(result);
        return { isError: !result.success || undefined, content: [{ type: "text", text }] };
      }
    );

    this.server.tool(
      "gdb_load",
      "Load an ELF file into GDB. By default loads symbols only (for source-level debugging: backtraces with file:line, variable names). Set flash=true to also program it onto the target.",
      {
        elfFile: z.string().describe("Path to .elf file with debug symbols"),
        flash: z.boolean().optional().describe("Also flash the ELF to the target (default: false, symbols only)"),
      },
      async ({ elfFile, flash }) => {
        const { symbols, flash: download } = flash
          ? await this.queueProgramming(() => this.gdb.loadFirmware(elfFile))
          : { symbols: await this.gdb.loadSymbols(elfFile), flash: undefined };

        // Announcing "Symbols loaded" for a load that did not happen is the
        // worst possible answer here: the caller stops trying, and every
        // later backtrace comes back anonymous for a reason it has been told
        // is already solved. Seen on hardware, reported as `Symbols loaded: `
        // with nothing after the colon.
        if (!symbols.success) {
          return { isError: true, content: [{ type: "text", text:
            `Symbols NOT loaded: ${JLinkMcpServer.resultText(symbols, "no reason reported")}` }] };
        }

        if (!download) {
          return { content: [{ type: "text", text: `Symbols loaded: ${symbols.output}\n\nBacktraces and variable inspection will now show source file:line info. Use flash=true to also program the target.` }] };
        }
        const flashText = download.success ? `Flash: ${download.output}` : `Flash failed: ${JLinkMcpServer.resultText(download, "no reason reported")}`;
        return { isError: !download.success || undefined, content: [{ type: "text", text: `Symbols: ${symbols.output}\n${flashText}` }] };
      }
    );

    this.server.tool("open_watch_dashboard",
      "Return the local read-only watch URL to open in a sidebar browser or a normal browser. Reuse this MCP session. For live global variables on Cortex-M with J-Link, load the matching ELF and call while halted once before resuming. Never halts the target.",
      {}, async () => {
        const url = await this.dashboard.open();
        let status = "";
        try {
          const snapshot = await this.dashboard.sample([], true);
          if (snapshot.channel) status = "\n" + snapshot.channel;
        }
        catch (e) { status = "\n" + (e instanceof Error ? e.message : String(e)); }
        return { content: [{ type: "text", text: url + status }] };
      }
    );

    this.server.tool("read_variable",
      "Read a variable's address, type and bounded value using existing GDB symbols. Accepts names, members and numeric array indexes; halt the target first. Arrays are limited to 16 elements and nesting to 3 levels.",
      {
        name: z.string().min(1).max(256).describe("Variable path, e.g. 'motor_speed', 'state.error' or 'buffer[0]'"),
        maxChars: z.number().int().min(128).max(8192).optional().describe("Maximum value text length (default 2048)"),
      },
      async ({ name, maxChars }) => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const result = await this.gdb.readVariable(name, maxChars);
        if (!result.success) return { isError: true, content: [{ type: "text", text: JLinkMcpServer.resultText(result, "Could not read variable; load matching ELF symbols and halt first.") }] };
        return { content: [{ type: "text", text: JSON.stringify(result.variable, null, 2) }] };
      }
    );

    this.server.tool(
      "gdb_backtrace",
      "Get a stack backtrace. With debug symbols loaded, shows function names, file paths, and line numbers.",
      {
        full: z.boolean().optional().describe("Include local variables in each frame (default false)"),
      },
      async ({ full }) => {
        const result = await this.gdb.backtrace(full ?? false);
        const text = JLinkMcpServer.resultText(result, "(no backtrace available)");

        // Judge frame #0, not the whole backtrace.
        //
        // A trailing `#4 0x... in ?? ()` is normal and healthy — it is the
        // unwinder running off the top of the stack past main, and it appears
        // in perfectly symbolised backtraces. Matching anywhere meant this
        // hint fired on a five-frame backtrace with names, files and line
        // numbers throughout, telling someone who had already loaded their ELF
        // to go and load their ELF.
        //
        // If frame #0 has no name, symbols are genuinely missing or wrong.
        const firstFrame = text.split("\n").find((l) => /^#0\b/.test(l.trim())) ?? text;
        const unresolved = /\?\?/.test(firstFrame);
        return { content: [{ type: "text", text: text + (unresolved
          ? this.hint("elf", 'No symbols: gdb_load { elfFile: "..." } for names and file:line.', true)
          : "") }] };
      }
    );

    this.server.tool("freertos_snapshot",
      "List FreeRTOS tasks and their top frames through an RTOS-aware GDB server. Halt first. GDB marks the selected task with '*'.",
      {},
      async () => {
        const result = await this.gdb.listThreads();
        if (!result.success) {
          return { isError: true, content: [{ type: "text", text: JLinkMcpServer.resultText(result, "Could not list GDB threads.") }] };
        }
        const text = "GDB thread snapshot (* = selected thread)\n" + result.output +
          "\n\nTask names and frames depend on the GDB server and matching ELF. If only the CPU thread appears, enable FreeRTOS awareness (JLINK_RTOS_PLUGIN or OpenOCD RTOS configuration).";
        return { content: [{ type: "text", text }] };
      }
    );

    this.server.tool(
      "gdb_disconnect",
      "Disconnect the GDB client (does not stop the GDB server)",
      {},
      async () => {
        // Clear breakpoints first. Debug resources — FPB comparators, vector
        // catches — are not cleared by the reset a probe issues, so a session
        // that just walks away leaves them armed. The target then takes a
        // debug event with no debugger attached, which escalates straight to
        // HardFault: observed on hardware as a board that ran fine until it
        // had once been debugged, then HardFaulted three instructions into
        // reset with CFSR clear and HFSR.DEBUGEVT set.
        const cleanup = this.gdb.isConnected() ? await this.clearDebugState() : undefined;
        this.gdb.disconnect();
        return { content: [{ type: "text", text: cleanup ? `GDB client disconnected. ${cleanup.detail}` : "GDB client disconnected" }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // RTT
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("rtt_connect", `Connect to RTT${probe.supportsRTT() ? "" : " (not supported by " + probe.displayName + ")"}`, {},
      async () => {
        if (!probe.supportsRTT()) return { content: [{ type: "text", text: `RTT is not supported by ${probe.displayName}` }] };
        if (!probe.isGDBServerRunning()) return { content: [{ type: "text", text: "GDB server must be running for RTT. Use start_debug_session or gdb_server_start first." }] };
        try {
          this.rttClient.clearBuffer();
          await this.rttClient.connect();
          probe.rttConnected = true;
          return { content: [{ type: "text", text: "Connected to RTT" }] };
        }
        catch (err) { probe.rttConnected = false; return { content: [{ type: "text", text: `Failed: ${err instanceof Error ? err.message : String(err)}` }] }; }
      }
    );

    this.server.tool("rtt_disconnect", "Disconnect from RTT", {},
      async () => { this.rttClient.disconnect(); probe.rttConnected = false; return { content: [{ type: "text", text: "Disconnected from RTT" }] }; }
    );

    this.server.tool("rtt_read",
      "Read RTT log lines (clean, parsed Zephyr format). Non-destructive — reading does not consume " +
      "the buffer. Returns the NEWEST lines by default; oldest:true returns the start of the buffer. " +
      "Note the buffer spans reflashes: its oldest lines may be from firmware you have since " +
      "replaced. rtt_clear drops them.",
      {
        count: z.number().min(1).max(500).optional().describe("How many lines (default 50)"),
        oldest: z.boolean().optional().describe("Return the OLDEST lines instead of the newest — use this to see boot output"),
      },
      async ({ count, oldest }) => {
        if (!this.rttClient.isConnected()) return { content: [{ type: "text", text: "RTT not connected. Use start_debug_session first." }] };

        // Reads are non-destructive — the buffer keeps everything up to its
        // cap — but only the newest lines were ever reachable, so a boot
        // banner scrolled away the moment the device got chatty and there was
        // no way to ask for it back.
        const held = this.rttClient.getLines(100000).length;
        const lines = oldest
          ? this.rttClient.getLines(100000).slice(0, count ?? 50)
          : this.rttClient.getLines(count ?? 50);
        return { content: [{ type: "text", text: lines.length > 0
          ? lines.join("\n") + (held > lines.length
              ? `\n\n[${lines.length} of ${held} lines${oldest ? " — oldest first" : " — newest; pass oldest:true for the start"}]`
              : "")
          : "No RTT output yet." + this.rttEmptyHint() }] };
      }
    );

    this.server.tool("rtt_search", "Search/filter RTT logs by level, module, or regex",
      {
        level: z.string().optional().describe("Log level: 'err', 'wrn', 'inf', 'dbg'"),
        module: z.string().optional().describe("Module name (partial match)"),
        pattern: z.string().optional().describe("Regex or text pattern"),
        count: z.number().min(1).max(500).optional().describe("Max results (default 50)"),
      },
      async ({ level, module, pattern, count }) => {
        const results = this.rttClient.search({ level, module, pattern, count: count ?? 50 });
        if (results.length === 0) {
          // "Your filter matched nothing" and "the stream is empty" are
          // different facts, and this used to answer the second when it meant
          // the first — telling someone with a full buffer that RTT had
          // probably stopped after a reset that never happened.
          const held = this.rttClient.getLines(100000).length;
          return { content: [{ type: "text", text: held === 0
            ? "No RTT output at all." + this.rttEmptyHint()
            : `No matches, but the buffer holds ${held} lines — so RTT is flowing and the filter is ` +
              `what excluded them. rtt_read shows recent lines unfiltered.` }] };
        }
        return { content: [{ type: "text", text: `Found ${results.length} matches:\n${results.map(formatLogLine).join("\n")}` }] };
      }
    );

    this.server.tool("rtt_send", "Send data to device via RTT down-channel",
      { data: z.string().describe("Data to send") },
      async ({ data }) => {
        const sent = this.rttClient.send(data);
        return { content: [{ type: "text", text: sent ? `Sent ${data.length} bytes` : "Failed: RTT not connected" }] };
      }
    );

    this.server.tool(
      "rtt_status",
      "Read SEGGER's RTT control block on the target: is it initialised, how much has the firmware " +
      "written, and how much has the probe collected. Use this when RTT is silent — it separates a " +
      "quiet device from a probe that stopped collecting, which look identical from rtt_read.",
      {
        address: z.string().optional().describe(
          "Address of the control block (your _SEGGER_RTT symbol), e.g. '0x20002050'. " +
          "Defaults to JLINK_RTT_ADDR if that is set."),
      },
      async ({ address }) => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();

        // Pointers on a stopped CPU describe a moment, not a trend.
        //
        // This tool exists to separate "quiet device" from "probe not
        // collecting", and it answered "quiet device" twice about a core that
        // diagnose_crash had silently halted. Nothing was pending because
        // nothing was running. Saying so is the difference between a reading
        // and a conclusion.
        const running = await this.probe.isTargetRunning?.();

        const configured = this.probe.getRttControlBlockAddress();
        const addr = address ? parseInt(address, 16) : configured;
        if (addr === undefined || !Number.isFinite(addr)) {
          return { content: [{ type: "text", text:
            "No control block address. Pass one, or set JLINK_RTT_ADDR to your firmware's " +
            "_SEGGER_RTT symbol. The probe finds it by scanning RAM and never reports back what it found." }] };
        }

        // 48 bytes covers the 16-byte ID, the two buffer counts, and all of
        // up-buffer 0 — which is where the pointers live.
        const r = await this.probe.readMemory(addr, 48);
        if (!r.success) {
          return { content: [{ type: "text", text:
            `Could not read the control block at 0x${addr.toString(16)}: ` +
            `${JLinkMcpServer.resultText(r, "no reason reported")}\n\n` +
            `Halt the target first if it is running.` }] };
        }

        const bytes = this.probe.parseMemoryDump(r.rawOutput).map((d) => d.hex).join(" ").split(/\s+/).filter(Boolean);
        if (bytes.length < 48) {
          return { content: [{ type: "text", text: `Short read at 0x${addr.toString(16)}: got ${bytes.length} of 48 bytes.` }] };
        }

        const id = bytes.slice(0, 16).map((b) => parseInt(b, 16))
          .filter((c) => c >= 0x20 && c < 0x7f).map((c) => String.fromCharCode(c)).join("");
        // SEGGER's layout: up-buffer 0 begins at offset 24; WrOff at +12,
        // RdOff at +16. WrOff is the target's, RdOff the host's.
        const word = (o: number) => parseLittleEndian32(bytes, o);
        const wr = word(36), rd = word(40), size = word(32);

        const lines = [`Control block at 0x${addr.toString(16)}`];

        // Without a valid ID the following words are not pointers, they are
        // whatever happens to be in RAM. Printing them as "buffer: 813175598
        // bytes" dresses noise as measurement, which is the habit this server
        // exists to break.
        if (!/SEGGER/.test(id)) {
          lines.push(
            `  ID        : ${JSON.stringify(id)}`,
            ``,
            `No RTT control block here. Either the firmware has not reached its RTT init yet,`,
            `or this is the wrong address — it should be your _SEGGER_RTT symbol. The remaining`,
            `fields are not shown because they would just be whatever is in RAM at that offset.`);
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        lines.push(
          `  ID        : ${JSON.stringify(id)}`,
          `  buffer    : ${size} bytes`,
          `  WrOff     : ${wr}   (written by the target)`,
          `  RdOff     : ${rd}   (written by the probe as it collects)`);
        {
          const pending = wr >= rd ? wr - rd : size - rd + wr;
          lines.push(pending === 0
            ? (running === false
                ? `  => nothing pending — but the CPU is HALTED, so it is not writing either. This says ` +
                  `nothing about whether RTT is being collected. Resume and look again.`
                : `  => nothing pending: the probe has collected everything written. Silence here is a quiet device.`)
            : `  => ${pending} bytes written and not collected. If this does not fall on a second look, the ` +
              `probe has stopped draining — which is what a reset or flash does to RTT. Restart collection ` +
              `by reconnecting RTT (JLINK_RTT_ADDR must be set for that to work).`);
        }
        return { content: [{ type: "text", text: lines.join("\n") }] };
      }
    );

    this.server.tool("rtt_clear", "Clear RTT buffer", {},
      async () => { this.rttClient.clearBuffer(); return { content: [{ type: "text", text: "RTT buffer cleared" }] }; }
    );

    // ═══════════════════════════════════════════════════════════════
    // TELNET PROXY
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("telnet_proxy_start",
      "Start a TCP relay that re-serves the RTT stream on another port, so an external decoder (Trice, Pigweed, or your own) can consume it alongside this server. It relays bytes; it does not decode them.",
      {},
      async () => { const r = await this.telnetProxy.start(); return { content: [{ type: "text", text: r.message }] }; }
    );
    this.server.tool("telnet_proxy_stop", "Stop telnet proxy", {},
      async () => { this.telnetProxy.stop(); return { content: [{ type: "text", text: "Telnet proxy stopped" }] }; }
    );
    this.server.tool("telnet_proxy_status", "Get telnet proxy status", {},
      async () => { return { content: [{ type: "text", text: JSON.stringify(this.telnetProxy.getStatus(), null, 2) }] }; }
    );
    this.server.tool("telnet_proxy_read", "Read raw data from telnet proxy buffer",
      { lines: z.number().min(1).max(500).optional().describe("Lines (default 100)") },
      async ({ lines }) => {
        const data = this.telnetProxy.getBuffer(lines ?? 100);
        return { content: [{ type: "text", text: data.length > 0 ? data.join("\n") : "No data" }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // RAW / CONFIG
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("probe_command", `Execute raw ${probe.displayName} commands`,
      { commands: z.array(z.string()).describe("Commands to execute") },
      async ({ commands }) => {
        const g = await this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.executeRaw(commands);

        // The transcript, always, verbatim. This is the escape hatch people
        // reach for precisely when the friendly tools have failed them, so it
        // is the one place that must not summarise, interpret, or replace the
        // probe's own words with advice.
        //
        // It used to route through resultText, which on a failure returns the
        // reason and suggested action instead of the output — so a recovery
        // that printed a full J-Link transcript came back as
        // "Recovery failed. Try: 1) reset with halt..." and nothing else.
        // Somebody debugging an unreachable target lost 25 minutes
        // re-running these commands by hand to see output this tool already
        // had in its hand.
        const transcript = (r.rawOutput || r.output || "").trimEnd();
        const note = !r.success && r.error ? `\n\n[tool note] ${r.error}` : "";
        return { isError: !r.success, content: [{ type: "text", text: transcript ? transcript + note : r.error || "(no output)" }] };
      }
    );

    this.server.tool("get_config", "Get probe, target, ELF/SVD paths and last-known GDB execution state without reading or halting the target.", {},
      async () => {
        // The configured target device belongs here: this is the tool an LLM
        // calls to ask "what am I pointed at?", and without it `set_device`
        // has no observable effect through the config surface at all.
        return { content: [{ type: "text", text: JSON.stringify({
          probe: probe.type,
          displayName: probe.displayName,
          device: probe.getDeviceName(),
          deviceConfigured: probe.isDeviceConfigured(),
          serialNumber: probe.getSerialNumber(),
          supportsRTT: probe.supportsRTT(),
          gdbServer: probe.getGDBServerStatus(),
          gdb: this.gdb.getStatus(),
          svdPath: this.svd.filePath ?? null,
          svdDevice: this.svd.getDevice()?.name ?? null,
          svdError: this.svd.configured ? this.svd.unavailableReason() : null,
          rttConnected: this.rttClient.isConnected(),
          rttControlBlockAddress: probe.getRttControlBlockAddress() ?? null,
        }, null, 2) }] };
      }
    );
  }

  /**
   * Render a probe/GDB result as text, preferring the most specific thing we
   * have: parsed output, then raw output, then the error the layer below
   * produced, and only then a generic fallback.
   *
   * The layer below often knows exactly what went wrong — "Target is running;
   * GDB cannot accept commands until it stops" — and dropping that in favour
   * of "Could not read memory" hands the caller a dead end. Observed on
   * hardware: reading during a run returned the generic string while the
   * client had produced an actionable one.
   */
  /**
   * Capability hints already emitted this session.
   *
   * A hint is worth roughly twenty tokens. Repeating one every call is how a
   * helpful line turns into noise that crowds out the output it was meant to
   * annotate, so most fire once and then stay quiet.
   */
  private readonly hintsShown = new Set<string>();

  /**
   * A short note about something the session is missing, attached to the
   * result that is worse for missing it.
   *
   * Deliberately at the point of degradation rather than in a preamble: a
   * model reads the output of the call it just made, and may never read a
   * banner from three calls ago. Two failure modes reported from real use —
   * never loading the ELF, and never supplying an SVD — are both invisible
   * unless the disappointing answer says what would have made it better.
   *
   * `repeat` is for the ELF hint alone. If a caller is still getting
   * unresolved frames on its fourth backtrace, saying so again is the entire
   * point; the others are advice, and advice ignored once is ignored.
   */
  private hint(key: string, text: string, repeat = false): string {
    if (!repeat && this.hintsShown.has(key)) return "";
    this.hintsShown.add(key);
    return `\n\n${text}`;
  }

  /**
   * Note for an RTT read that came back empty, when the control block address
   * is unknown.
   *
   * Silence has two causes that look identical from here: a quiet device, and
   * a probe that stopped collecting. The second happens at every reset and
   * flash, and cannot be recovered without the address — which J-Link finds by
   * scanning RAM and never reports back. So an empty read is the moment to
   * mention it.
   */
  private rttEmptyHint(): string {
    if (this.probe.getRttControlBlockAddress() !== undefined) return "";
    return this.hint("rtt-addr",
      "RTT empty. If it stopped after a reset or flash, set JLINK_RTT_ADDR to your _SEGGER_RTT symbol so it can be recovered.");
  }

  /** True when no SVD is loaded, so peripheral reads cannot be decoded. */
  private get svdMissing(): boolean {
    return !!this.svd.unavailableReason();
  }

  private static resultText(
    r: { success?: boolean; output?: string; rawOutput?: string; error?: string; suggestedAction?: string },
    fallback: string
  ): string {
    // For a failure the reason outranks the output. A failing reset carried a
    // careful explanation in `error` and the raw text `@"Resetting target"` in
    // `rawOutput` — and reporting the output meant the reply said the target
    // had been reset while the result said it had not.
    const reason = [r.error, r.suggestedAction].filter((x) => x && x.trim()).join(" ");
    if (r.success === false && reason) return reason;

    if (r.output?.trim()) return r.output;
    if (r.rawOutput?.trim()) return r.rawOutput;
    if (reason) return reason;
    return fallback;
  }

  private async readPeripheralRegisters(registers: SvdRegister[]): Promise<{ lines: string[]; failed: boolean }> {
    const probe = this.probe;
    const output: string[] = [];
    let failed = false;
    const canBatch = (reg: SvdRegister) => reg.size === 32 && reg.address % 4 === 0 &&
      /^(read-only|read-write|read-writeOnce)$/i.test(reg.access ?? "") && !reg.hasReadAction;
    for (let start = 0; start < registers.length;) {
      const first = registers[start];
      let end = start + 1;
      if (probe instanceof JLinkBackend && canBatch(first)) {
        while (end < registers.length && canBatch(registers[end]) &&
               registers[end].address === first.address + (end - start) * 4) end++;
      }
      const result = await probe.readMmio(first.address, first.size as MmioWidth, end - start);
      failed ||= !result.success;
      // Never retry a partially completed transfer: a register may have read side effects.
      for (let i = start; i < end; i++) {
        const reg = registers[i];
        output.push(result.success
          ? formatDecoded(reg, Number(result.values[i - start]), decodeValue(reg, Number(result.values[i - start])))
          : `${reg.name}: could not read — ${JLinkMcpServer.resultText(result, "no data")}`);
      }
      output.push(`  Confidence: ${result.confidence}; state: ${result.targetState}; transport: ${result.transport}; width: ${result.accessWidth}; commands: ${result.commands.join("; ")}`);
      start = end;
    }
    return { lines: output, failed };
  }

  private queueProgramming<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.programmingQueue.then(operation);
    this.programmingQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async runUnlock(image?: { filePath: string; baseAddress?: number }) {
    const probe = this.probe;
    if (!(probe instanceof JLinkBackend)) return { isError: true, content: [{ type: "text" as const, text: "Unlock requires the J-Link backend." }] };
    const device = probe.getDeviceName(), serial = probe.getSerialNumber();
    const result = await this.queueProgramming(async () => {
      if (probe.getDeviceName() !== device || probe.getSerialNumber() !== serial) {
        return { success: false, text: "Target selection changed before recovery. Confirm the current target." };
      }
      const guard = await this.requireDevice();
      if (guard) return { success: false, text: guard.content[0].text };
      if (!unlockMethod(device)) return { success: false, text: `No supported recovery method for ${device}.` };
      return this.withGdbSessionRestored(image ? "flashing" : "unlocking", () => probe.programWithUnlock(image));
    });
    return { isError: !result.success || undefined, content: [{ type: "text" as const, text: result.text }] };
  }

  /** Clean both the debugger's list and comparators left armed by earlier sessions. */
  private async clearDebugState(): Promise<{ ok: boolean; detail: string }> {
    const failures: string[] = [];
    try {
      if (this.probe.type !== "jlink") {
        const halted = await this.probe.halt();
        if (!halted.success) return { ok: false, detail: `Could not halt the target. ${JLinkMcpServer.resultText(halted, "No reason reported.")}` };
      }
      const r = await this.probe.clearBreakpoints();
      if (!r.success) failures.push(`Could not clear the debugger's breakpoints. ${JLinkMcpServer.resultText(r, "No reason reported.")}`);
    } catch (err) {
      failures.push(`Could not clear the debugger's breakpoints. ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const d = await this.probe.disarmDebugState();
      if (!d.ok) failures.push(`Could not disarm debug hardware. ${d.detail}`);
    } catch (err) {
      failures.push(`Could not disarm debug hardware. ${err instanceof Error ? err.message : String(err)}`);
    }
    return failures.length
      ? { ok: false, detail: failures.join("\n") }
      : { ok: true, detail: "Breakpoints cleared (debug comparators disarmed)" };
  }

  private async describeExceptionFrame(regs: Record<string, string>, cfsr?: number): Promise<string> {
    const ipsr = parseInt(regs.IPSR, 16);
    if (!ipsr) return "Unavailable: no active exception confirmed by IPSR.";
    // MSTKERR, MLSPERR, STKERR and LSPERR invalidate a simple stack-frame read.
    if (cfsr !== undefined && (cfsr & 0x3030)) {
      return "Unavailable: fault status reports an error stacking exception state.";
    }

    let excReturn = parseInt(regs.LR, 16);
    let handlerEntrySp: number | undefined;
    if (this.gdb.getStatus().targetState === "halted") {
      // GDB may recover the handler's entry SP and LR after its prologue.
      const frame = await this.gdb.inspectStopped("frame apply level 0 info frame");
      if (frame.success) {
        const savedPc = frame.output.match(/\bsaved pc = (0x[\da-f]+)\b/i)?.[1];
        const previousSp = frame.output.match(/\bPrevious frame's sp is (0x[\da-f]+)\b/i)?.[1];
        if (savedPc && previousSp && /^0xffffffe[19d]$|^0xfffffff[19d]$/i.test(savedPc)) {
          excReturn = Number(savedPc);
          handlerEntrySp = Number(previousSp);
        }
      }
    }
    if (!/^ffffffe[19d]$|^fffffff[19d]$/.test(excReturn.toString(16))) {
      return "Unavailable: no supported EXC_RETURN value in the handler frame.";
    }

    const stack = excReturn & 4 ? "PSP" : "MSP";
    const sp = stack === "MSP" && handlerEntrySp !== undefined ? handlerEntrySp : parseInt(regs[stack], 16);
    if (!Number.isInteger(sp) || sp <= 0 || sp > 0xffffffe0 || sp % 4 !== 0) {
      return `Unavailable: ${stack} is missing or is not a valid aligned stack address.`;
    }

    // The eight integer words start at SP in both the basic and FPU frames.
    const result = await this.probe.readMemory(sp, 32);
    const bytes: string[] = [];
    if (result.success) {
      for (const line of this.probe.parseMemoryDump(result.rawOutput)) {
        if (parseInt(line.address, 16) !== sp + bytes.length) break;
        bytes.push(...line.hex.split(/\s+/));
        if (bytes.length >= 32) break;
      }
    }
    if (bytes.length < 32) return `Unavailable: could not read 32 contiguous bytes from ${stack}.`;

    const pc = parseLittleEndian32(bytes, 24);
    const xpsr = parseLittleEndian32(bytes, 28);
    const returnsToThread = Boolean(excReturn & 8);
    if (!(xpsr & 0x01000000) || (pc & 1) || returnsToThread !== ((xpsr & 0x1ff) === 0)) {
      return `Unavailable: words at ${stack} do not match the expected exception frame (check for a modified handler stack).`;
    }

    const hex = (value: number) => `0x${value.toString(16).padStart(8, "0")}`;
    const lines = [`${stack}=${hex(sp)} (EXC_RETURN=${hex(excReturn)}, ${excReturn & 16 ? "basic" : "extended"} frame)`];
    if (stack === "MSP" && handlerEntrySp === undefined) {
      lines.push("Using the live MSP; a handler that adjusted MSP may require an unwound frame.");
    }
    ["R0", "R1", "R2", "R3", "R12", "LR", "PC", "xPSR"].forEach((name, i) => {
      lines.push(`  ${name.padEnd(5)} = ${hex(parseLittleEndian32(bytes, i * 4))}`);
    });
    if (cfsr === undefined || (cfsr & 0x400) || ipsr < 3 || ipsr > 7) {
      lines.push(`\n→ Stacked PC=${hex(pc)} (the faulting instruction is not confirmed)`);
    } else {
      lines.push(`\n→ Faulting instruction at PC=${hex(pc)}`);
    }
    if (!this.gdb.getStatus().elfFile) {
      lines.push("Source unavailable: load the matching debug ELF with gdb_load.");
    } else {
      const source = await this.gdb.inspectStopped(`info line *${hex(pc)}`);
      lines.push(source.success && /^Line \d+ of /m.test(source.output)
        ? `Source: ${source.output}`
        : "Source unavailable: GDB returned no source line for the stacked PC.");
    }
    return lines.join("\n");
  }

  /**
   * Run a probe-CLI operation that needs exclusive access to the probe, and
   * put any live GDB session back afterwards.
   *
   * flash and erase must spawn JLinkExe — GDB has no equivalent for writing a
   * .hex — and a J-Link serves one client at a time. Doing that alongside a
   * running GDB server evicts the server: the child GDB stays alive attached
   * to a dead socket, and the caller only finds out when their next command
   * fails for reasons that look nothing like "your flash did this".
   *
   * So take the session down deliberately, do the work, and bring it back.
   * Every step is reported: silently losing a debug session is the bug, and
   * silently restoring one would only be a quieter version of the same
   * problem. If the restore fails the caller is told exactly what state they
   * are in rather than left to discover it.
   */
  private async withGdbSessionRestored(
    label: string,
    fn: () => Promise<{ success: boolean; text: string }>
  ): Promise<{ success: boolean; text: string }> {
    const probe = this.probe;
    const hadServer = probe.isGDBServerRunning();
    const hadClient = this.gdb.isConnected();
    const hadRtt = probe.rttConnected;
    const notes: string[] = [];

    if (hadServer || hadClient) {
      notes.push(`Stopped the GDB session for ${label} (a probe serves one client at a time).`);
      if (hadClient) this.gdb.disconnect();
      if (hadRtt) { this.rttClient.disconnect(); probe.rttConnected = false; }
      if (hadServer && probe instanceof JLinkBackend) {
        if (!await probe.stopGDBServerAndWait()) {
          return { success: false, text: `Could not confirm J-Link GDB Server stopped before ${label}.` };
        }
      } else if (!(probe instanceof JLinkBackend)) {
        if (hadServer) probe.stopGDBServer();
        await sleep(500);
      }
    }

    const result = await fn().catch((err: unknown) => ({
      success: false,
      text: `Error while ${label}: ${err instanceof Error ? err.message : String(err)}`,
    }));

    if (!hadServer && !hadClient) return result;

    const restored: string[] = [];
    const failed: string[] = [];
    if (hadServer) {
      const r = await probe.startGDBServer();
      if (r.success) {
        restored.push("GDB server");
        if (!(probe instanceof JLinkBackend)) await sleep(2000);
      }
      else failed.push(`GDB server (${r.message})`);
    }
    if (hadClient && !failed.length) {
      const r = await this.gdb.connect("localhost", probe.getGDBServerStatus().gdbPort);
      if (r.success) restored.push("GDB client");
      else failed.push(`GDB client (${r.error || r.output})`);
    }
    if (!hadRtt) {
      // Say it. RTT not being restored is invisible otherwise — the reply reads
      // "Restored: GDB server, GDB client." and a caller has no way to tell
      // whether RTT was deliberately absent or quietly dropped.
      notes.push("RTT was not connected before this, so it was not restored.");
    }
    if (hadRtt && !failed.length) {
      // Resume before reconnecting. The server just halted the core on attach,
      // and RTT connected to a halted target finds no control block and stays
      // silent — which after a flash reads as "flashing broke RTT".
      try {
        const { note } = await this.connectRttToRunningTarget();
        restored.push(`RTT${note}`);
      } catch (e: any) { failed.push(`RTT (${e?.message ?? e})`); }
    }

    if (restored.length) notes.push(`Restored: ${restored.join(", ")}.`);

    // The RTT buffer is not cleared, deliberately — a ring buffer keeping what
    // it already had is the normal contract, and the pre-flash log is often
    // the reason you flashed. But it does mean the oldest lines now belong to
    // firmware that is no longer on the chip, which is worth saying once
    // rather than leaving someone to wonder why boot output looks wrong.
    if (label === "flashing") {
      const held = this.rttClient.getLines(100000).length;
      if (held > 0) {
        notes.push(`RTT buffer still holds ${held} lines from before the flash — rtt_clear drops them.`);
      }
    }
    if (failed.length) {
      notes.push(`COULD NOT RESTORE: ${failed.join("; ")}. Reconnect with gdb_connect before debugging further.`);
    }
    return { ...result, text: [result.text, ...notes].join("\n") };
  }

  /**
   * Attach our GDB client when the server is running without one.
   *
   * The J-Link GDB Server halts the core on attach and holds it, and it also
   * hosts the RTT telnet port — so anything using RTT needs the server up.
   * But CPU-control routing keys off whether a *client* is connected, so a
   * server with no client is the one configuration where every halt, reset,
   * step and read spawns a competing JLinkExe and evicts the server. RTT dies
   * with it, and the target is left halted with nothing driving it.
   *
   * That is reachable from the documented happy path: start_debug_session
   * brings up the server and RTT, and the next reset kills the stream.
   *
   * Connecting a client puts everything back on one channel. The alternative
   * — bracketing each call with a server stop and restart, as flash does —
   * would drop the RTT stream on every single control operation, which is a
   * worse answer to the same question.
   */
  private async ensureGdbSession(): Promise<void> {
    if (!this.probe.isGDBServerRunning()) return;
    if (this.gdb.isConnected()) return;
    try {
      await this.gdb.connect("localhost", this.probe.getGDBServerStatus().gdbPort);
    } catch {
      // Best-effort. If it fails the caller still gets the JLinkExe path,
      // which is the behaviour they had before.
    }
  }

  /**
   * Connect RTT to a target that is actually executing.
   *
   * Two things have to be true before RTT produces anything, and both are
   * easy to get wrong independently:
   *
   *  - The core must be running. The GDB server halts it on attach and holds
   *    it, so anything that brings the server up has stopped the firmware.
   *  - The firmware must have reached the point where it builds its RTT
   *    control block. The probe finds that block by scanning RAM when RTT
   *    connects, and does not retry — connect too early and RTT is silent
   *    forever, with no error anywhere.
   *
   * The failure is silent in both directions: the up channel produces nothing
   * and the down channel swallows commands, so it reads as "RTT is broken"
   * rather than "the target was not running yet". This has now been fixed
   * twice in two different call sites; it lives in one place so there is not
   * a third.
   */
  private async connectRttToRunningTarget(): Promise<{ resumed: boolean; note: string }> {
    const resumed = await this.probe.resume();
    // Give the firmware time to reach its RTT init before the scan happens.
    await sleep(500);
    await this.rttClient.connect();
    this.probe.rttConnected = true;

    // Connecting our telnet client is not the same as the probe collecting.
    // J-Link scans for the control block once, at its own moment, and after a
    // flash — which resets the target — that scan can land while the firmware
    // has not yet initialised the block. Nothing retries it. Measured after a
    // flash: the firmware had written 490 bytes and the probe had collected
    // none of them, so every read said "No RTT output yet" while the device
    // was talking the whole time.
    //
    // Pointing it at a known address is not a retry of the scan; it replaces
    // it. Best-effort, and silent when no address is configured, because the
    // stream may well be fine — the scan usually does land.
    // Needs a GDB client, since the restart has to travel to the GDB server
    // that owns the RTT port rather than to a JLinkExe of our own.
    await this.ensureGdbSession();
    await this.probe.restartRTT();

    return {
      resumed: resumed.success,
      note: resumed.success ? "" : " (warning: could not resume the target, so RTT may stay silent)",
    };
  }

  private registerResources(): void {
    this.server.resource("rtt-output", "rtt://output",
      { description: "Clean RTT output (ANSI stripped, Zephyr logs parsed)", mimeType: "text/plain" },
      async () => ({ contents: [{ uri: "rtt://output", text: this.rttClient.getLines(200).join("\n"), mimeType: "text/plain" }] })
    );

    this.server.resource("gdb-server-log", "probe://gdb-server-log",
      { description: `Recent ${this.probe.displayName} GDB server output`, mimeType: "text/plain" },
      async () => ({ contents: [{ uri: "probe://gdb-server-log", text: this.probe.getGDBServerOutput(200).join("\n"), mimeType: "text/plain" }] })
    );

    this.server.resource("system-status", "probe://status",
      { description: "Overall system status", mimeType: "application/json" },
      async () => {
        const status = { probe: this.probe.type, displayName: this.probe.displayName, gdbServer: this.probe.getGDBServerStatus(), rtt: this.rttClient.getStats(), telnetProxy: this.telnetProxy.getStatus(), runningProcesses: this.processManager.listRunning() };
        return { contents: [{ uri: "probe://status", text: JSON.stringify(status, null, 2), mimeType: "application/json" }] };
      }
    );
  }

  private registerPrompts(): void {
    const probeName = this.probe.displayName;

    this.server.prompt("debug-embedded", "Start an embedded debugging session.", {},
      async () => ({
        messages: [{ role: "user", content: { type: "text", text:
`You are an embedded debugging assistant with a ${probeName} debug probe.

## IMPORTANT: Device setup
If no device is configured, you MUST do this first:
1. Call **list_devices** to scan for connected probes
2. Call **set_device** with the target name (e.g., "nRF52840_XXAA", "STM32F407VG", "STM32L073RZ")
Then call **start_debug_session** to begin.

## Key tools:
- **list_devices** - Scan for connected probes (always works, even without device set)
- **set_device** - Set target device name (REQUIRED before debugging)
- **start_debug_session** - One-call setup: GDB server + RTT + boot log
- **snapshot** - Full device state in one call
- **diagnose_crash** - Auto-decode fault registers
- **gdb_connect** / **gdb_command** - Full GDB debugging (source-level with .elf symbols)
- **gdb_load** - Load .elf for symbols (set flash=true to also program)
- **get_config** - Check ELF/SVD paths and last-known target state without halting
- **describe_register** - Look up register addresses and field definitions from SVD without hardware
- **read_variable** - Read a variable's address, type and bounded value; halt first
- **set_breakpoint** - Supply either address or symbol (e.g. main); symbols require a halted GDB session
- **rtt_read** / **rtt_search** - Device logs (${this.probe.supportsRTT() ? "supported" : "not supported by " + probeName})
- **read_memory** / **read_registers** - Inspect device state
- halt/resume/reset/step - CPU control
- flash/erase - Firmware programming. Use unlock_support to check device recovery. unlock_target requires consent for mass erase.

## ARM Cortex-M memory map:
- 0x00000000: Vector table
- 0x20000000: SRAM
- 0xE000ED28: CFSR (fault status)

Start by checking list_devices, then set_device, then start_debug_session.` }}],
      })
    );

    this.server.prompt("crash-analysis", "Diagnose a crash. Use diagnose_crash tool.", {},
      async () => ({
        messages: [{ role: "user", content: { type: "text", text: "My device crashed. Use diagnose_crash first, then explain what happened." } }],
      })
    );

    this.server.prompt("analyze-rtt-output", "Analyze RTT output for errors and anomalies", {},
      async () => {
        const lines = this.rttClient.getLines(200);
        const errs = this.rttClient.search({ level: "err", count: 20 });
        const wrns = this.rttClient.search({ level: "wrn", count: 20 });
        const sections = [];
        if (errs.length > 0) sections.push("## Errors:\n" + errs.map(formatLogLine).join("\n"));
        if (wrns.length > 0) sections.push("## Warnings:\n" + wrns.map(formatLogLine).join("\n"));
        sections.push("## Full log:\n" + (lines.length > 0 ? lines.join("\n") : "(No RTT data)"));
        return { messages: [{ role: "user", content: { type: "text", text: `Analyze this RTT output for faults, errors, anomalies:\n\n${sections.join("\n\n")}` } }] };
      }
    );

    this.server.prompt("peripheral-inspect", "Inspect peripheral registers",
      { peripheral: z.string().optional().describe("Peripheral name"), baseAddress: z.string().optional().describe("Base address hex") },
      async ({ peripheral, baseAddress }) => ({
        messages: [{ role: "user", content: { type: "text", text: `Inspect ${peripheral || "peripheral"} registers.${baseAddress ? ` Base: ${baseAddress}.` : ""} Use list_peripherals and describe_register to look up register addresses and fields, then read_peripheral or decode_register to inspect values.` } }],
      })
    );
  }

  async startStdio(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    log("MCP Server started on stdio");
  }

  dispose(): void {
    this.dashboard.close();
    this.gdb.disconnect();
    this.rttClient.disconnect();
    this.telnetProxy.stop();
    this.probe.dispose();
    this.processManager.killAll();
  }
}

function formatLogLine(l: ParsedLogLine): string {
  if (l.deviceTime && l.level && l.module) return `[${l.deviceTime}] <${l.level}> ${l.module}: ${l.message}`;
  return l.message;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
