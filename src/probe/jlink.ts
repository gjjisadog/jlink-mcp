import { spawn } from "child_process";
import { once } from "events";
import { ProbeBackend, ProbeState, ProbeErrorCode, CommandResult, GDBServerInfo, parseLittleEndian32, MmioWidth, MmioReadResult } from "./backend";
import { ProcessManager } from "../utils/process-manager";
import { log, logError, logRaw } from "../utils/logger";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { detectedProtection, nativeAccess, permanentProtection, provisionerUnlock, unlockMethod } from "./unlock";

/** One entry from J-Link's internal device list. */
export interface SupportedDevice {
  manufacturer: string;
  name: string;
  core: string;
  /** Total flash across all areas, in bytes. */
  flashSize: number;
  flashBase?: number;
  ramSize: number;
}

export interface JLinkConfig {
  installDir: string;
  device: string;
  interface: "SWD" | "JTAG";
  speed: number;
  serialNumber?: string;
  gdbPort: number;
  rtosPlugin?: string;
  rttTelnetPort: number;
  /**
   * Address of the SEGGER RTT control block, when it is known.
   *
   * J-Link normally locates this itself by scanning RAM. Knowing it lets us
   * re-point the probe at the block after a target reset, which J-Link does
   * not do on its own — see restartRTT().
   */
  rttControlBlockAddress?: number;
  swoTelnetPort: number;
}

const GDB_SERVER_PROCESS = "jlink-gdb-server";

// Lines that are JLink connection boilerplate
const BOILERPLATE_PATTERNS = [
  /^SEGGER J-Link Commander/, /^DLL version/, /^J-Link Commander will now exit/,
  /^Connecting to J-Link/, /^Firmware: J-Link/, /^Hardware version:/,
  /^J-Link uptime/, /^S\/N:/, /^License\(s\):/, /^USB speed mode:/, /^VTref=/,
  /^Device ".*" selected/, /^Connecting to target via SWD/, /^Connecting to target via JTAG/,
  /^ConfigTargetSettings\(\)/, /^InitTarget\(\)/, /^Found SW-DP with ID/, /^DPIDR:/,
  /^CoreSight/, /^AP map detection/, /^AP\[\d+\]:/, /^CPUID register:/,
  /^Feature set:/, /^Cache:/, /^Found Cortex-/, /^FPUnit:/,
  /^Security extension: /, /^Secure debug:/, /^ROMTbl\[\d+\]/, /^\[\d+\]\[\d+\]:/,
  /^Memory zones:/, /^\s*Zone:/, /^Cortex-M\d+ identified/, /^Type "connect"/,
  /^Please specify/, /^Specify target/, /^$/,
  /^SWD selected\./, /^DAP initialized/, /^Scanning AP map/, /^Iterating through AP map/,
  /^I-Cache L1:/, /^D-Cache L1:/, /^OnDisconnectTarget\(\)/,
  /^Syntax:/, /^Sleep\(\d+\)/, /^Script processing completed/,
];

/**
 * Strip JLink connection boilerplate from output, keeping the data.
 *
 * On Windows the prompt is printed without a trailing newline, so the data
 * line arrives glued: "J-Link>58020400 = ...". Matching that prefix as a
 * whole-line boilerplate pattern dropped the reading itself from `output`;
 * strip the prompt, then judge what remains.
 */
export function stripBoilerplate(raw: string): string {
  return raw.split(/\r?\n/)
    .map((line) => line.replace(/^J-Link>/, ""))
    .filter((line) => {
      const t = line.trim();
      return t && !BOILERPLATE_PATTERNS.some((p) => p.test(t));
    })
    .join("\n").trim();
}

function findJLinkInstallDir(): string {
  const candidates = [
    "/opt/SEGGER/JLink", "/usr/local/SEGGER/JLink", "/Applications/SEGGER/JLink",
    "C:\\Program Files\\SEGGER\\JLink", "C:\\Program Files (x86)\\SEGGER\\JLink",
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  for (const base of ["/opt/SEGGER", "/Applications/SEGGER", "/usr/local/SEGGER"]) {
    if (fs.existsSync(base)) {
      try {
        const entries = fs.readdirSync(base).filter((e) => e.startsWith("JLink"));
        if (entries.length > 0) return path.join(base, entries.sort().reverse()[0]);
      } catch { /* ignore */ }
    }
  }
  return "";
}

export class JLinkBackend extends ProbeBackend {
  readonly type = "jlink" as const;
  readonly displayName = "SEGGER J-Link";

  private config: JLinkConfig;
  private processManager: ProcessManager;
  /** ExpDevList output, including the user's custom device definitions. */
  private deviceCatalog: SupportedDevice[] | null = null;

  private gdbOutputBuffer: string[] = [];

  constructor(config: Partial<JLinkConfig>, processManager: ProcessManager) {
    super();
    this.processManager = processManager;
    this.config = {
      installDir: config.installDir || findJLinkInstallDir(),
      device: config.device?.trim() || "Unspecified",
      interface: config.interface || "SWD",
      speed: config.speed || 4000,
      serialNumber: config.serialNumber,
      gdbPort: config.gdbPort || 2331,
      rtosPlugin: config.rtosPlugin?.trim(),
      rttTelnetPort: config.rttTelnetPort || 19021,
      rttControlBlockAddress: config.rttControlBlockAddress,
      swoTelnetPort: config.swoTelnetPort || 2332,
    };
  }

  private get jlinkExe(): string {
    const exe = process.platform === "win32" ? "JLink.exe" : "JLinkExe";
    return this.config.installDir ? path.join(this.config.installDir, exe) : exe;
  }

  private get gdbServerExe(): string {
    const exe = process.platform === "win32" ? "JLinkGDBServerCL.exe" : "JLinkGDBServerCLExe";
    return this.config.installDir ? path.join(this.config.installDir, exe) : exe;
  }

  /**
   * Raw JLinkExe execution. Does NOT include preflight/locking.
   * Use the public methods (which call withPreflight) instead.
   *
   * Notes on flags:
   *  - `-ExitOnError 1` is intentionally NOT passed. J-Link Commander
   *    treats the transient "Failed to initialize DAP" line emitted before
   *    a successful `connect under reset` fallback as an error, causing
   *    the interpreter to bail before running the user's script. That
   *    breaks any target where the first attach attempt is unreliable
   *    (e.g. STM32L0 at 4 MHz SWD, MCU running from MSI). We classify
   *    real failures below by parsing stdout instead. Attach-only reads
   *    inhibit those retries and must stop if a setup command fails.
   */
  private async execRaw(
    commands: string[],
    speedOverride?: number,
    opts: { autoconnect?: boolean; serial?: string; unlock?: boolean; attachOnly?: boolean } = {}
  ): Promise<CommandResult> {
    const speed = speedOverride ?? this.config.speed;
    const args = ["-NoGui", "1"];
    if (opts.autoconnect === false) {
      // Exporting the catalog needs no target or configured chip name.
      args.push("-AutoConnect", "0");
    } else {
      args.push(
        "-device", this.config.device,
        "-if", this.config.interface,
        "-speed", String(speed),
        "-AutoConnect", opts.unlock || opts.attachOnly ? "0" : "1",
      );
      const serial = opts.serial ?? this.config.serialNumber;
      if (serial) args.push("-SelectEmuBySN", serial);
      if (opts.unlock || opts.attachOnly) args.push("-ExitOnError", "1");
    }
    if (opts.attachOnly) {
      // Apply these before connect so J-Link skips target initialization and reset-based retries.
      commands = ["exec ForceAttachTarget=1", "exec InhibitConnectRetries=1", "connect", ...commands];
    }
    const timeoutMs = opts.unlock ? 120000 : opts.autoconnect === false ? 10000 : 30000;

    log(`[J-Link] ${commands.join("; ")}${speedOverride ? ` (speed=${speed})` : ""}`);

    return new Promise<CommandResult>((resolve) => {
      const proc = spawn(this.jlinkExe, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let stdout = "", stderr = "";
      let timedOut = false;

      proc.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
      proc.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });

      proc.stdin?.on("error", () => { /* the process reports startup failure */ });
      proc.stdin?.end(commands.concat(["exit"]).join("\n") + "\n");

      proc.on("error", (err) => {
        clearTimeout(timer);
        logError("J-Link spawn error", err);
        this.setState(ProbeState.DISCONNECTED);
        resolve({ success: false, rawOutput: stdout, output: stdout, error: `Failed to spawn JLinkExe: ${err.message}`, errorCode: ProbeErrorCode.PROBE_NOT_FOUND });
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) {
          resolve({ success: false, rawOutput: stdout, output: stripBoilerplate(stdout), error: `J-Link timed out after ${timeoutMs / 1000}s`, errorCode: ProbeErrorCode.TIMEOUT });
          return;
        }
        logRaw("jlink", commands.join("; "), stdout);
        if (code !== 0) logError(`J-Link exited with code ${code}`);
        const result: CommandResult = { success: code === 0, rawOutput: stdout, output: stripBoilerplate(stdout), error: stderr || undefined };
        // Classify failures from stdout. Since -ExitOnError is no longer
        // set, JLinkExe may exit 0 even when the target could not be
        // reached (it drops to the interactive prompt and quietly runs
        // `exit`), so we must also flip `success` when we detect a
        // structural failure — otherwise recovery logic that keys off
        // `result.success` would incorrectly treat this as fine.
        const raw = (stdout + "\n" + stderr).toLowerCase();
        if (permanentProtection.test(raw)) {
          result.success = false;
          result.errorCode = ProbeErrorCode.RECOVERY_DISABLED;
          result.error = "SEGGER reports permanent protection or disabled mass erase.";
        } else if (detectedProtection.test(raw) && !opts.unlock) {
          result.success = false;
          result.errorCode = ProbeErrorCode.TARGET_LOCKED;
          result.error = "TARGET_LOCKED: SEGGER detected device protection. Use unlock_support to check recovery options.";
        } else if (raw.includes("failed to open dll") || raw.includes("no j-link") || raw.includes("no emulators found") || raw.includes("cannot connect to the probe/programmer")) {
          result.success = false;
          result.errorCode = ProbeErrorCode.PROBE_NOT_FOUND;
          result.suggestedAction = "No J-Link probe found. Check USB connection.";
        } else if (raw.includes("inittarget() returned error") || raw.includes("could not connect") || raw.includes("cannot connect")) {
          result.success = false;
          result.errorCode = ProbeErrorCode.TARGET_UNREACHABLE;
          result.lastSuccessfulStage = "probe_connected";
          result.suggestedAction = opts.attachOnly
            ? "Target attach without initialization failed. Check target power and wiring or reduce the debug speed."
            : "Target attach failed. Try: reset with halt, reduce speed, or power cycle.";
        }
        resolve(result);
      });

      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL"); // Keep the probe lock until the child has actually exited.
      }, timeoutMs);
    });
  }

  /**
   * Deterministic recovery sequence:
   * 1. Stop GDB server if running
   * 2. Try connect under reset
   * 3. If that fails, reduce speed (4000 → 1000 → 400) and retry
   */
  async recover(): Promise<boolean> {
    log("[J-Link] Starting recovery sequence");

    // Stop GDB server to release the probe
    if (this.isGDBServerRunning()) {
      log("[J-Link] Recovery: stopping GDB server");
      this.stopGDBServer();
      await sleep(1000);
    }

    // Try connect under reset at various speeds
    const speeds = [this.config.speed, 1000, 400];
    for (const speed of speeds) {
      log(`[J-Link] Recovery: trying connect under reset at ${speed} kHz`);
      const result = await this.execRaw(["r", "halt", "sleep 200", "regs"], speed);
      if (result.errorCode === ProbeErrorCode.TARGET_LOCKED || result.errorCode === ProbeErrorCode.RECOVERY_DISABLED) break;
      if (result.success) {
        log(`[J-Link] Recovery succeeded at ${speed} kHz`);
        if (speed !== this.config.speed) {
          log(`[J-Link] Keeping reduced speed: ${speed} kHz (was ${this.config.speed})`);
          this.config.speed = speed;
        }
        this.setState(ProbeState.TARGET_ATTACHED);
        return true;
      }
    }

    log("[J-Link] Recovery failed at all speeds");
    this.setState(ProbeState.PROBE_CONNECTED);
    return false;
  }

  /**
   * Override preflight to use execRaw directly (avoids deadlock since
   * preflight is called inside acquireLock from withPreflight).
   */
  async preflight(): Promise<CommandResult | null> {
    const result = await this.execRaw([`mem 0xE000EDF0, 4`]);
    if (!result.success) {
      if (result.errorCode === ProbeErrorCode.TARGET_LOCKED || result.errorCode === ProbeErrorCode.RECOVERY_DISABLED) return result;
      return {
        success: false,
        rawOutput: result.rawOutput,
        output: "Preflight failed: cannot read DHCSR. Target may be unreachable.",
        error: result.error,
        errorCode: ProbeErrorCode.TARGET_UNREACHABLE,
        lastSuccessfulStage: "probe_connected",
        suggestedAction: "Try reset with halt, reduce SWD speed, or power cycle.",
      };
    }
    this.setState(ProbeState.TARGET_ATTACHED);
    return null;
  }

  // ── ProbeBackend implementation ──────────────────────────────────
  // Commander control operations generally use withPreflight for locking
  // and recovery. Memory reads must preserve the running firmware's state.
  //
  // Routing note: when a GDB session is connected, the J-Link probe can
  // only serve one client. Spawning JLinkExe alongside a running
  // JLinkGDBServer forces the server's session shut, which is what
  // caused `halt`/`readMemory`/etc. to leave the GDB client seeing a
  // dead remote. So CPU-control and read paths prefer the GDB bridge
  // when it is available; JLinkExe is used only when no GDB session is
  // up (or for operations GDB can't perform, like `mem` before a
  // session exists). Set `JLINK_MCP_GDB_ROUTING=0` to force the legacy
  // JLinkExe path unconditionally.

  /** True when we should prefer the GDB bridge over spawning JLinkExe. */
  private useGdb(): boolean {
    const optOut = process.env.JLINK_MCP_GDB_ROUTING;
    if (optOut === "0" || optOut?.toLowerCase() === "false") return false;
    return !!this.gdbBridge?.isConnected();
  }

  /**
   * Translate a caller-supplied register name into what GDB accepts.
   *
   * The `read_register` tool documents J-Link-style names ('PC', 'SP',
   * 'R0'), but GDB's register names are lowercase and case-sensitive —
   * `info registers PC` fails with "Invalid register `PC'". Strip an
   * optional `$` sigil, lowercase, and map the J-Link-only spellings
   * that have a GDB equivalent.
   */
  private static toGdbRegName(name: string): string {
    const n = name.trim().replace(/^\$/, "").toLowerCase();
    const aliases: Record<string, string> = {
      "sp(r13)": "sp",
      "lr(r14)": "lr",
      "pc(r15)": "pc",
      r13: "sp",
      r14: "lr",
      r15: "pc",
      psr: "xpsr",
      apsr: "xpsr",
      epsr: "xpsr",
      ipsr: "xpsr",
    };
    return aliases[n] ?? n;
  }

  /** Wrap a GDB command result in the shared `CommandResult` shape. */
  private async runViaGdb(cmd: string, timeoutMs: number = 10000): Promise<CommandResult> {
    const r = await this.gdbBridge!.command(cmd, timeoutMs);
    return {
      success: r.success,
      rawOutput: r.output,
      output: r.output,
      error: r.error,
    };
  }

  async getDeviceInfo(): Promise<CommandResult> {
    if (this.useGdb()) return this.runViaGdb("info registers");
    return this.withPreflight("getDeviceInfo", () => this.execRaw(["halt", "regs"]));
  }
  async halt(): Promise<CommandResult> {
    if (this.useGdb()) {
      // Halt out-of-band, not through the command channel.
      //
      // The J-Link GDB Server is a synchronous remote, so while the target
      // runs GDB sits in its resume loop and stops reading stdin altogether.
      // A halt typed as a command — `interrupt` or `monitor halt` — is never
      // read, and just times out. Confirmed on hardware: after one `continue`
      // the GDB server logged nothing further, and every subsequent command
      // sat for the full client timeout. SIGINT is the only channel GDB is
      // still listening on.
      const bridge = this.gdbBridge;
      if (bridge?.interrupt) {
        const r = await bridge.interrupt(5000);
        if (r.success) {
          return { success: true, rawOutput: r.output, output: r.output, error: r.error };
        }
      }
      // No out-of-band channel, or it failed: the target is most likely
      // already stopped, where `monitor halt` is both safe and sufficient.
      return this.runViaGdb("monitor halt", 5000);
    }
    return this.withPreflight("halt", () => this.execRaw(["halt"]));
  }
  async resume(): Promise<CommandResult> {
    if (this.useGdb()) {
      // Kick the target running but don't block waiting for a stop event
      // — resume is fire-and-forget. Short timeout so callers see prompt
      // return.
      return this.runViaGdb("continue", 500);
    }
    return this.withPreflight("resume", () => this.execRaw(["go"]));
  }
  /**
   * Reset the target, optionally leaving it stopped at the reset vector.
   *
   * This used to hand-roll a vector catch: set DEMCR.VC_CORERESET, reset,
   * clear it. That was reinventing something J-Link already does, and doing
   * it worse. Per SEGGER's reset-strategy reference, the default Cortex-M
   * strategy (type 0) *is* a vector-catch reset — "the device should halt
   * immediately after a reset (before it can execute any user-application
   * instruction), which is ensured by setting the VC_CORERESET in the DEMCR"
   * — and the GDB server documents `monitor reset` as "resets and halts the
   * target CPU". Type 0 also lets J-Link pick the per-device sequence, which
   * matters on parts whose reset needs vendor-specific handling; a hand-built
   * sequence silently opts out of that.
   *
   *   https://kb.segger.com/J-Link_Reset_Strategies
   *
   * So the reset itself is J-Link's job. Ours is to check it actually
   * happened — see verifyResetHalt. A reset that quietly does nothing (the
   * probe owned by another process, say) otherwise reports success while the
   * core keeps running, which is how this landed as "PC in main after
   * reset(halt)" and got misread as a missing vector catch.
   *
   * @param strategy Optional J-Link reset type. Omit to let J-Link choose,
   *   which SEGGER recommends. Type 1 resets the core only via VECTRESET and
   *   leaves peripherals alone; type 2 drives the reset pin.
   */
  async reset(halt = false, strategy?: number): Promise<CommandResult> {
    if (this.useGdb()) {
      // Note on sequencing: each of these MUST be a separate `command()`
      // call. GDBClient writes the string straight to stdin and resolves on
      // the first result record, so a "cmd\ncmd" string leaves the second
      // response orphaned in the shared buffer, where it can satisfy the
      // *next* command's completion check and desync every reply after it.
      const mon = strategy === undefined ? "monitor reset" : `monitor reset ${strategy}`;

      // Halt first, because a reset is a recovery action and the moment you
      // reach for one is precisely when the target is running.
      //
      // The J-Link GDB server is a synchronous remote: while the target runs
      // it stops reading stdin, so every command typed at it is silently
      // refused. Measured on hardware — an entire reset sequence refused
      // command by command while the tool still reported success, leaving the
      // core running in main and the PC wherever its delay loop had reached:
      //
      //   [GDB] > (refused, target running) monitor reset
      //   [GDB] > (refused, target running) x/1wx 0xe000edfc
      //   [GDB] > (refused, target running) monitor reset
      //
      // halt() goes out of band over SIGINT, which is the only channel a
      // synchronous remote is still listening on.
      await this.halt();

      if (halt) {
        return this.verifyResetHalt(await this.runViaGdb(mon, 8000));
      }

      const reset = await this.runViaGdb(mon, 8000);
      if (!reset.success) return reset;
      const go = await this.runViaGdb("monitor go", 5000);
      return {
        success: go.success,
        rawOutput: [reset.rawOutput, go.rawOutput].filter(Boolean).join("\n"),
        output: [reset.output, go.output].filter(Boolean).join("\n"),
        error: go.error,
      };
    }

    // Reset doesn't need preflight — it IS the recovery action.
    const setType = strategy === undefined ? [] : [`RSetType ${strategy}`];
    if (halt) {
      // `r` halts on its own; there is no `halt` here on purpose. Adding one
      // cannot help — if `r` stopped at the vector the halt is a no-op, and
      // if it did not, halting late just parks the PC wherever startup had
      // reached and makes a broken reset look like a working one.
      return this.verifyResetHalt(await this.acquireLock(() => this.execRaw([...setType, "r"])));
    }
    return this.acquireLock(() => this.execRaw([...setType, "r", "go"]));
  }

  /** Read one 32-bit little-endian word, or null if the read did not land. */
  private async readWord32(address: number): Promise<number | null> {
    const r = await this.readMemory(address, 4);
    if (!r.success) return null;
    const bytes = this.parseMemoryDump(r.rawOutput).map((d) => d.hex).join(" ").split(/\s+/).filter(Boolean);
    return bytes.length >= 4 ? parseLittleEndian32(bytes, 0) : null;
  }

  /**
   * Confirm a halting reset actually left the core at the reset vector.
   *
   * The check is against the vector table the *target* is using — VTOR, then
   * the word at VTOR+4 — rather than a hardcoded address, so it holds for
   * bootloaders and relocated tables too. The Thumb bit is masked off, and a
   * small window is allowed because some strategies stop a few instructions
   * in.
   *
   * If anything needed for the check cannot be read, the original result is
   * returned untouched. An unverifiable reset is not a failed one, and
   * inventing a failure here would be the same class of lie as the silent
   * success this exists to catch.
   */
  private async verifyResetHalt(reset: CommandResult): Promise<CommandResult> {
    if (!reset.success) return reset;

    // Not verifiable while RTT is being collected, so do not try.
    //
    // J-Link collects RTT in stop mode by default (SetAllowStopMode): it
    // halts the core, reads the buffer, and starts it again. Measured — after
    // `monitor reset` the server logged "Starting target CPU..." with no
    // resume of ours in between, and the PC read back from inside main,
    // differing between the GDB and JLinkExe channels because the core was
    // moving between the two reads. Closing our telnet client does not stop
    // that; the collector is J-Link's, not ours.
    //
    // The reset itself is fine. Reporting failure here would be the same lie
    // this function exists to catch, only pointed the other way — and it did
    // exactly that for one round, failing a reset that had worked.
    //
    //   https://kb.segger.com/J-Link_Command_Strings
    if (this.rttConnected) return reset;

    const vtor = await this.readWord32(0xe000ed08);
    if (vtor === null) return reset;
    const vector = await this.readWord32((vtor & 0xffffff80) + 4);
    if (vector === null || vector === 0 || vector === 0xffffffff) return reset;

    const pcResult = await this.readRegister("PC");
    const pc = parseInt(pcResult.output.match(/0x([0-9a-fA-F]+)/)?.[1] ?? "", 16);
    if (!Number.isFinite(pc)) return reset;

    const entry = vector & ~1;
    if (pc >= entry && pc <= entry + 0x20) return reset;

    return {
      ...reset,
      success: false,
      errorCode: ProbeErrorCode.TARGET_UNREACHABLE,
      error:
        `Reset reported success but the core is at 0x${pc.toString(16)}, not the reset vector ` +
        `0x${entry.toString(16)} (from VTOR 0x${vtor.toString(16)}).`,
      suggestedAction: this.rttConnected
        ? "RTT is connected, and that is the likely explanation rather than the reset failing. " +
          "J-Link collects RTT in stop mode by default (SetAllowStopMode is enabled): it halts " +
          "the core, reads the buffer, and starts it again. A core cannot be held at the reset " +
          "vector while that is running. Disconnect RTT first if you need the target to stay " +
          "put. See https://kb.segger.com/J-Link_Command_Strings"
        : "Most often another process owns the probe (a GDB server or a second JLinkExe), so the " +
          "reset command was accepted and discarded. Check for other J-Link processes, then " +
          "retry. If the target needs a different reset strategy, pass one — see " +
          "https://kb.segger.com/J-Link_Reset_Strategies",
    };
  }
  async step(): Promise<CommandResult> {
    if (this.useGdb()) return this.runViaGdb("stepi", 5000);
    return this.withPreflight("step", () => this.execRaw(["halt", "s"]));
  }

  /**
   * Read `length` bytes at `address`.
   *
   * The byte count goes to J-Link Commander as bare hex digits.
   *
   * `mem` parses its length as hex, so a decimal count is silently misread:
   * `mem 0x0, 20` returns 0x20 = 32 bytes and `mem 0x0, 256` returns 0x256 =
   * 598. Both observed on hardware. Every caller passing a decimal length —
   * readFaultRegisters asking for 20, snapshot asking for 64 — was
   * over-reading, and any caller counting bytes back got the wrong answer.
   *
   * It must be bare hex, NOT 0x-prefixed: `mem 0xe000edf0, 0x4` is rejected
   * outright. Address takes 0x, length does not.
   */
  async readMemory(address: number, length: number): Promise<CommandResult> {
    if (this.useGdb()) return this.readMemoryViaGdb(address, length);
    const cmd = `mem 0x${address.toString(16)}, ${length.toString(16)}`;
    // The read itself tests reachability. Preflight can reset the target on failure.
    return this.withPreflight("readMemory", () => {
      if (this.useGdb()) return this.readMemoryViaGdb(address, length);
      if (this.isGDBServerRunning() || this.gdbBridge?.isConnected()) {
        return Promise.resolve({ success: false, rawOutput: "", output: "", errorCode: ProbeErrorCode.PROBE_BUSY,
          error: "J-Link is in use by GDB. Use gdb_connect with GDB routing enabled and halt before reading memory." });
      }
      return this.execRaw([cmd], undefined, { attachOnly: true });
    }, true);
  }
  async readMmio(address: number, width: MmioWidth, count = 1, zone?: string): Promise<MmioReadResult> {
    const result: MmioReadResult = { success: false, rawOutput: "", output: "", address: `0x${address.toString(16)}`,
      accessWidth: width, values: [], transport: "jlink-commander", commands: [], targetState: "unknown",
      confidence: "unverified", warning: "Debugger observation is not independently verified. Direct access state and MEM-AP are unknown; J-Link may halt if required by the target. Multiple items are not an atomic snapshot." };
    const fail = (errorCode: ProbeErrorCode, error: string) => ({ ...result, success: false, errorCode, error });
    if (![8, 16, 32].includes(width) || !Number.isInteger(address) || address < 0 ||
        !Number.isInteger(count) || count < 1 || count * (width / 8) > 4096 ||
        address % (width / 8) !== 0 || address + count * (width / 8) > 0x100000000 ||
        (zone !== undefined && !/^[A-Za-z0-9_ ()-]{1,80}$/.test(zone)))
      return fail(ProbeErrorCode.MMIO_INVALID_REQUEST, "Invalid MMIO address, alignment, width, count or zone");
    return this.acquireLock(async () => {
      if (this.gdbBridge?.isConnected()) {
        result.transport = "jlink-gdb";
        result.targetState = this.gdbBridge.getStatus?.().targetState ?? "unknown";
        if (zone) return fail(ProbeErrorCode.MMIO_UNSUPPORTED, "Memory zones are supported only by Commander; GDB will not be displaced.");
        if (result.targetState !== "halted" || !this.gdbBridge.inspectStopped)
          return fail(ProbeErrorCode.MMIO_READ_FAILED, "MMIO requires an existing halted GDB session; halt explicitly if safe.");
        for (let i = 0; i < count; i++) {
          const at = address + i * width / 8;
          const command = `monitor memU${width} 0x${at.toString(16)}`;
          result.commands.push(command);
          const raw = await this.gdbBridge.inspectStopped(command);
          result.rawOutput += raw.output + "\n";
          if (!raw.success) return fail(ProbeErrorCode.MMIO_READ_FAILED, raw.error || "GDB MMIO read failed");
          const matches = [...raw.output.matchAll(/Reading from address (0x[0-9a-f]+) \(Data = (0x[0-9a-f]+)\)/gi)];
          if (matches.length !== 1) return fail(ProbeErrorCode.MMIO_LENGTH_MISMATCH, "Expected exactly one monitor value");
          if (Number(matches[0][1]) !== at) return fail(ProbeErrorCode.MMIO_ADDRESS_MISMATCH, "Unexpected monitor address");
          const value = Number(matches[0][2]);
          if (value >= 2 ** width) return fail(ProbeErrorCode.MMIO_LENGTH_MISMATCH, "Monitor value exceeds access width");
          result.values.push(`0x${value.toString(16).padStart(width / 4, "0")}`);
        }
      } else {
        if (this.isGDBServerRunning()) return fail(ProbeErrorCode.PROBE_BUSY, "J-Link is in use by GDB. Use gdb_connect and halt explicitly if safe.");
        const command = `mem${width} ${zone ? zone + ":" : ""}0x${address.toString(16)}, ${count.toString(16)}`;
        result.commands.push(command);
        const raw = await this.execRaw([command], undefined, { attachOnly: true });
        result.rawOutput = raw.rawOutput;
        const checked = this.validateMemoryRead(raw, address, count * width / 8);
        if (!checked.success) return fail(checked.errorCode!, checked.error || "Invalid MMIO data");
        for (let i = 0; i < checked.bytes.length; i += width / 8) {
          const hex = checked.bytes.slice(i, i + width / 8).reverse().join("");
          result.values.push(`0x${hex.toLowerCase()}`);
        }
      }
      return { ...result, success: true, output: result.values.join(" ") };
    });
  }

  async writeMemory(address: number, value: number): Promise<CommandResult> {
    if (this.useGdb()) {
      return this.runViaGdb(`set {unsigned int}0x${address.toString(16)} = 0x${value.toString(16)}`, 5000);
    }
    return this.withPreflight("writeMemory", () => this.execRaw([`w4 0x${address.toString(16)}, 0x${value.toString(16)}`]));
  }

  async readAllRegisters(): Promise<CommandResult> {
    if (this.useGdb()) return this.runViaGdb("info all-registers", 5000);
    return this.withPreflight("readAllRegisters", () => this.execRaw(["halt", "regs"]));
  }
  /**
   * Read one named register.
   *
   * The JLinkExe path deliberately does NOT use `rreg`. J-Link Commander
   * rejects both the ARM mnemonics and the architectural names it prints as
   * valid — `rreg PC` and `rreg R15` both answer "Illegal register name." and
   * dump a 100-entry list — so the tool returned an error page instead of a
   * value. `regs` prints the whole set reliably, so read the set and pick the
   * register out of it with the parser that already understands both the
   * J-Link and GDB formats.
   *
   * This also makes the tool answer the question that was asked: previously a
   * successful call returned the entire register dump.
   */
  async readRegister(name: string): Promise<CommandResult> {
    if (this.useGdb()) return this.runViaGdb(`info registers ${JLinkBackend.toGdbRegName(name)}`, 5000);

    const result = await this.withPreflight("readRegister", () => this.execRaw(["halt", "regs"]));
    if (!result.success) return result;

    const regs = this.parseRegisters(result.rawOutput);
    const wanted = JLinkBackend.toCanonicalRegName(name);
    const value = regs?.[wanted];
    if (value === undefined) {
      return {
        ...result,
        success: false,
        output: `Unknown register '${name}'. Available: ${regs ? Object.keys(regs).join(", ") : "(none parsed)"}`,
      };
    }
    return { ...result, output: `${wanted} = ${value}` };
  }

  /**
   * Normalize a register name to the spelling `parseRegisters` produces.
   * Accepts the ARM mnemonics, the Rn forms, and a `$` sigil.
   */
  private static toCanonicalRegName(name: string): string {
    const n = name.trim().replace(/^\$/, "").toUpperCase();
    const aliases: Record<string, string> = {
      R13: "SP", R14: "LR", R15: "PC",
      "SP(R13)": "SP", "R14(LR)": "LR", "R15(PC)": "PC",
    };
    return aliases[n] ?? n;
  }

  /**
   * Read memory over the GDB session and normalize the output to the
   * J-Link Commander format (`ADDR = XX XX ...  ASCII`) so downstream
   * consumers like `readFaultRegisters` / `parseMemoryDump` don't need to
   * care which channel served the read.
   */
  async readSnapshot(address: number, length: number): Promise<CommandResult> {
    if (!this.gdbBridge?.isConnected()) return this.readMemory(address, length);
    return this.readMemoryViaGdb(address, length, true);
  }

  private async readMemoryViaGdb(address: number, length: number, stoppedOnly = false): Promise<CommandResult> {
    const command = `x/${length}bx 0x${address.toString(16)}`;
    const raw = stoppedOnly
      ? await this.gdbBridge!.inspectStopped!(command)
      : await this.gdbBridge!.command(command, 5000);
    const normalized = raw.output
      .split("\n")
      .map((line) => {
        const m = line.match(/^\s*0x([0-9a-fA-F]+)\s*(?:<[^>]*>)?\s*:\s*(.+)$/);
        if (!m) return line;
        const addr = m[1].toUpperCase().padStart(8, "0");
        const bytes = m[2]
          .trim()
          .split(/\s+/)
          .map((b) => b.replace(/^0x/, "").padStart(2, "0"));
        const ascii = bytes
          .map((h) => {
            const c = parseInt(h, 16);
            return c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : ".";
          })
          .join("");
        return `${addr} = ${bytes.join(" ")}  ${ascii}`;
      })
      .join("\n");
    return {
      success: raw.success,
      rawOutput: normalized,
      output: normalized,
      error: raw.error,
    };
  }

  async flash(filePath: string, baseAddress?: number): Promise<CommandResult> {
    const addr = baseAddress !== undefined ? ` 0x${baseAddress.toString(16)}` : "";
    return this.withPreflight("flash", () => this.execRaw(["r", "halt", `loadfile ${filePath}${addr}`, "r", "go"]));
  }

  /** Caller has obtained per-operation consent and serialized target selection. */
  async programWithUnlock(image?: { filePath: string; baseAddress?: number }): Promise<{ success: boolean; text: string }> {
    const device = this.config.device;
    const method = unlockMethod(device);
    if (!method) return { success: false, text: `No supported recovery method for ${device}.` };
    const catalog = await this.listSupportedDevices();
    const flashBase = catalog.find(d => d.name.toLowerCase() === device.toLowerCase())?.flashBase;
    if (flashBase === undefined) return { success: false, text: `No flash bank is available to verify recovery for ${device}.` };
    return this.acquireLock(async () => {
      const config = { ...this.config };
      let recoveryStarted = false;
      try {
        if (!config.installDir) {
          const dir = (process.env.PATH || "").split(path.delimiter).find(d => d && fs.existsSync(path.join(d, this.jlinkExe)));
          if (!dir) throw new Error("Set JLINK_INSTALL_DIR to the SEGGER installation for device recovery.");
          config.installDir = path.dirname(fs.realpathSync(path.join(dir, this.jlinkExe)));
        } else {
          config.installDir = path.resolve(config.installDir);
        }
        if (image) {
          const file = image.filePath;
          if (/["\r\n\0]/.test(file) || !/\.(hex|elf|bin)$/i.test(file)) throw new Error("Expected a .hex, .elf or .bin firmware path.");
          await fs.promises.access(file, fs.constants.R_OK);
          const stat = await fs.promises.stat(file);
          if (!stat.isFile() || !stat.size) throw new Error("Firmware must be a readable, nonempty file.");
          if (/\.bin$/i.test(file) && image.baseAddress === undefined) throw new Error("Supply baseAddress for a raw .bin image.");
        }
        let serial = config.serialNumber;
        if (!serial) {
          const scan = await this.listDevices();
          const usb = Array.from(scan.rawOutput.matchAll(/J-Link\[\d+\]:\s*Connection:\s*USB,\s*Serial number:\s*(\d+)/gi));
          if (usb.length !== 1) throw new Error("Select the USB probe with set_serial_number before recovery.");
          serial = usb[0][1];
        }
        if (!/^\d+$/.test(serial) || Number(serial) <= 0 || Number(serial) > 0xffffffff) throw new Error("Recovery requires a numeric USB probe serial number.");
        // A locked LM3S may expose no debug port to diagnose. The standalone
        // Commander operation is explicitly destructive, even on a healthy
        // part. Automatic flashing always requires positive protection evidence.
        const access = await nativeAccess(config, serial, false, flashBase);
        const explicitCommander = !image && method.family === "LM3Sxxx" && access === "unreachable";
        if (access === "unreachable" && !explicitCommander) throw new Error("Cannot attach to the target. Protection was not confirmed.");
        if (explicitCommander || access === "locked") {
          recoveryStarted = true;
          if (method.tool === "DevPro") {
            await provisionerUnlock(config, serial, method.family);
          } else if (method.tool === "Commander") {
            const command = "unlock " + method.family + (method.family === "LM3Sxxx" ? " 1" : "");
            const r = await this.execRaw([command], undefined, { unlock: true, serial });
            if (!r.success || /\b(?:failed|error|timeout|unknown command)\b|press enter to start unlock/i.test(r.rawOutput)) {
              throw new Error(r.error || r.output || "Commander recovery failed.");
            }
          } else if (await nativeAccess(config, serial, true, flashBase) !== "unlocked") {
            throw new Error("SEGGER did not confirm an erasing recovery.");
          }
          if (await nativeAccess(config, serial, false, flashBase) !== "accessible") {
            throw new Error("Could not read the target after recovery. Check whether the device requires a power cycle.");
          }
        }
        const note = recoveryStarted ? `Recovered ${device} via ${method.tool} and verified debug access.` :
          `${device} is accessible. No unlock was needed.`;
        if (!image) return { success: true, text: note };

        const address = image.baseAddress === undefined ? "" : ` 0x${image.baseAddress.toString(16)}`;
        const r = await this.execRaw(["ExitOnError 1", "r", "halt", `loadfile "${path.resolve(image.filePath)}"${address}`, "r", "go"], undefined, { serial });
        const download = r.rawOutput.split(/Downloading file \[[^\r\n]*?\]\.\.\./i)[1];
        if (!r.success || !download || !/^\s*O\.K\.\s*$/im.test(download) || /\b(?:failed|error)\b/i.test(download)) {
          return { success: false, text: note + " Flash failed. " + (r.error || r.output || "Download was not confirmed.") };
        }
        return { success: true, text: `${note} Flashed ${image.filePath}.` };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { success: false, text: (recoveryStarted ? "Recovery could not be verified. Flash may already be erased. " : "") + detail };
      }
    });
  }
  async erase(): Promise<CommandResult> {
    return this.withPreflight("erase", () => this.execRaw(["erase"]));
  }

  /**
   * Breakpoints during a GDB session must go through GDB.
   *
   * The JLinkExe path is doubly wrong once a session is live. It evicts the
   * GDB server (one client per probe), and the breakpoint it sets dies with
   * the transient JLinkExe process anyway — so the caller loses their session
   * and does not even get a breakpoint for it. GDB's own breakpoints persist
   * for the life of the session and are what `resume`/`gdb_wait` will actually
   * stop on.
   */
  async setBreakpoint(address: number): Promise<CommandResult> {
    if (this.useGdb()) return this.runViaGdb(`break *0x${address.toString(16)}`, 5000);
    return this.withPreflight("setBreakpoint", () => this.execRaw([`SetBP 0x${address.toString(16)}`]));
  }
  async clearBreakpoints(): Promise<CommandResult> {
    if (!this.useGdb()) {
      // Commander handles are local to the short-lived process that set them.
      return { success: true, rawOutput: "", output: "No active GDB breakpoint list." };
    }

    const halted = await this.halt();
    if (!halted.success) return halted;
    const deleted = await this.runViaGdb("delete breakpoints", 5000);
    if (!deleted.success) return deleted;
    // Breakpoints placed via `monitor setbp` live in the server's own list.
    return this.runViaGdb("monitor clrbp", 5000);
  }

  async disarmDebugState(): Promise<{ ok: boolean; detail: string }> {
    const device = this.config.device.toLowerCase();
    const core = this.deviceCatalog?.find(d => d.name.toLowerCase() === device)?.core;
    if (core && !/^cortex-m/i.test(core)) {
      return { ok: false, detail: `direct debug register cleanup is only supported on Cortex-M (selected core: ${core})` };
    }
    if (this.useGdb()) return super.disarmDebugState();
    if (this.isGDBServerRunning() || this.gdbBridge?.isConnected()) {
      return { ok: false, detail: "J-Link is in use by GDB. Connect with gdb_connect and enable GDB routing before retrying." };
    }

    const writes = JLinkBackend.debugStateRegisters.map(([addr, value]) => `w4 0x${addr.toString(16)}, 0x${value.toString(16)}`);
    // Use one attachment so Commander cannot reinitialize the debug unit between writes.
    const result = await this.acquireLock(() => this.execRaw(["ExitOnError 1", "halt", ...writes]));
    return result.success
      ? { ok: true, detail: "debug hardware disarmed" }
      : { ok: false, detail: `Commander cleanup failed: ${result.error || result.output || result.rawOutput || "no reason reported"}` };
  }

  async executeRaw(commands: string[]): Promise<CommandResult> {
    for (const line of commands.join("\n").split(/[\r\n]+/)) {
      const command = line.trim();
      let error: string | undefined;
      if (/^(?:usb|ip)(?:\s+"?\?"?)?$|^(?:selectprobe|selprb)(?:\s|$)/i.test(command)) {
        error = "Interactive probe selection is disabled. Use list_devices and set_serial_number.";
      } else {
        const device = command.match(/^(?:device(?:\s+|$)|exec\s+device\s*=\s*)(.*)$/i)?.[1];
        if (device !== undefined) {
          error = await this.checkDevice(device.trim().replace(/^"(.*)"$/, "$1"));
        }
      }
      if (error) return { success: false, rawOutput: "", output: "", error };
    }
    return this.withPreflight("executeRaw", () => this.execRaw(commands));
  }

  // ── GDB Server ───────────────────────────────────────────────────

  async startGDBServer(): Promise<{ success: boolean; message: string }> {
    return this.acquireLock(() => this.startGDBServerLocked());
  }

  private async startGDBServerLocked(): Promise<{ success: boolean; message: string }> {
    if (this.processManager.get(GDB_SERVER_PROCESS)) {
      return { success: true, message: "GDB Server is already running" };
    }

    const args = [
      "-device", this.config.device,
      "-if", this.config.interface,
      "-speed", String(this.config.speed),
      "-port", String(this.config.gdbPort),
      "-RTTTelnetPort", String(this.config.rttTelnetPort),
      "-SWOPort", String(this.config.swoTelnetPort),
      // Note: `-singlerun` is intentionally NOT set. That flag makes
      // JLinkGDBServer exit the moment the target is reset or the GDB
      // client disconnects, which caused control-plane desync — the
      // child GDB process would still think it was connected while the
      // remote socket was dead, producing "monitor command not supported"
      // and "program has no registers now" errors. We manage server
      // lifetime explicitly via `stopGDBServer()` / `dispose()`.
      "-vd", "-noir", "-LocalhostOnly", "1", "-nogui", "-strict",
    ];
    if (this.config.serialNumber) args.push("-select", `USB=${this.config.serialNumber}`);
    if (this.config.rtosPlugin) args.push("-rtos", this.config.rtosPlugin);

    // Retry a probe that is busy. The usual cause is the previous session's
    // server: killed a moment ago, but the USB device is not free the instant
    // the process is signalled. One suite tearing down and the next starting
    // 2.2 s later was enough to lose the probe for an entire suite.
    let lastDetail = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        this.gdbOutputBuffer = [];
        const managed = this.processManager.spawn(GDB_SERVER_PROCESS, this.gdbServerExe, args, { windowsHide: true });
        for (const [stream, isError] of [[managed.process.stdout, false], [managed.process.stderr, true]] as const) {
          let partial = "";
          const record = (line: string) => {
            if (!line) return;
            (isError ? logError : log)(`[GDB Server] ${line}`);
            this.gdbOutputBuffer.push(isError ? `[ERR] ${line}` : line);
            if (this.gdbOutputBuffer.length > 1000) this.gdbOutputBuffer.shift();
          };
          stream?.on("data", (d: Buffer) => {
            const lines = (partial + d.toString()).split(/\r?\n/);
            partial = lines.pop() ?? "";
            for (const line of lines) record(line);
          });
          stream?.on("end", () => record(partial));
        }

        // Spawning is not starting. The server takes a moment to claim the
        // probe, and if another process still holds it, it prints "Connecting
        // to J-Link failed" and exits ~200 ms later. Returning success on the
        // spawn alone reported a running server that was already dead, and
        // the whole suite that followed ran with no GDB server and no RTT.
        const ready = await this.awaitGdbServerReady(managed);
        if (ready.ok) {
          this.setState(ProbeState.GDB_RUNNING);
          return { success: true, message: `GDB Server started on port ${this.config.gdbPort}, RTT telnet on port ${this.config.rttTelnetPort}` };
        }

        lastDetail = ready.detail;
        this.processManager.kill(GDB_SERVER_PROCESS);
        if (ready.terminal) return { success: false, message: `GDB Server failed to start. ${lastDetail}` };
        if (attempt < 3) {
          log(`[J-Link] GDB Server did not come up (${ready.detail}); retrying (${attempt + 1}/3)`);
          await new Promise((r) => setTimeout(r, 1500));
        }
      } catch (err) {
        logError("Failed to start GDB Server", err);
        return { success: false, message: `Failed to start GDB Server: ${err instanceof Error ? err.message : String(err)}` };
      }
    }

    this.setState(ProbeState.PROBE_CONNECTED);

    // Report what the server said; only name contention when the evidence
    // supports it.
    //
    // This used to assert "check for another JLinkGDBServer or JLinkExe
    // holding the probe" on every failure. Measured against a target whose
    // debug port was unpowered, the server's own words were
    // "ERROR: Could not connect to target" — and the same output showed
    // "J-Link is connected" and "Listening on TCP/IP port 2331", i.e. proof
    // the probe was *not* contended. Someone acting on that message killed
    // processes for nothing.
    //
    // A guess printed with this much confidence is worse than no guess, and
    // it is exactly what this server keeps being wrong about elsewhere.
    const contended = /in use|already|another|cannot open|failed to open/i.test(lastDetail);
    const targetSide = /could not connect to target|no target|target voltage/i.test(lastDetail);
    return {
      success: false,
      message:
        `GDB Server failed to start after 3 attempts. It said: ${lastDetail}\n` +
        (targetSide
          ? "That is a target-side failure: the probe is fine and the chip is not answering. " +
            "Check target power and the debug connection."
          : contended
            ? "A J-Link serves one client at a time; another JLinkGDBServer or JLinkExe may hold it."
            : "Cause unclear from that message — check the GDB server output via gdb_server_status."),
    };
  }

  /**
   * Wait for the GDB server to claim the probe, or to fail trying.
   *
   * Readiness is the server's own "Waiting for GDB connection" banner. The
   * failure to watch for is the probe being held by someone else — most often
   * the previous session's server, which had been killed moments earlier but
   * had not yet released the USB device.
   */
  private awaitGdbServerReady(
    managed: { process: { once(e: string, cb: (...a: any[]) => void): void } },
    timeoutMs = 15000
  ): Promise<{ ok: boolean; detail: string; terminal?: boolean }> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok: boolean, detail: string, terminal = false) => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(timer);
        resolve({ ok, detail, terminal });
      };
      const deviceError = () => this.gdbOutputBuffer.find(
        (line) => /failed to get index for device name/i.test(line)
      );
      const rejectDevice = (reason?: string) => finish(false,
        `${reason ?? `GDB Server does not recognize ${JSON.stringify(this.config.device)}.`} ` +
        "Use search_devices and check JLINK_INSTALL_DIR.", true);

      // The output already streams into gdbOutputBuffer, so watch that rather
      // than adding a second listener that could race with the first.
      const poll = setInterval(() => {
        const unknownDevice = deviceError();
        if (unknownDevice) return rejectDevice(unknownDevice);
        const text = this.gdbOutputBuffer.join("\n");
        if (/waiting for gdb connection/i.test(text)) return finish(true, "ready");
        const failure = text.match(/(connecting to j-link failed[^\n]*|could not connect to j-link[^\n]*)/i);
        if (failure) return finish(false, failure[1].trim());
      }, 50);

      managed.process.once("close", (code: number | null) => {
        const unknownDevice = deviceError();
        // SEGGER's -6 is reported as 250 on POSIX or unsigned -6 on Windows.
        if (unknownDevice || code === 250 || code === -6 || code === 0xfffffffa) {
          return rejectDevice(unknownDevice);
        }
        const text = this.gdbOutputBuffer.join("\n");
        const reason = text.match(/(connecting to j-link failed[^\n]*)/i)?.[1];
        finish(false, reason
          ? `${reason.trim()} (exit code ${code}). Another process is probably holding the probe.`
          : `server exited with code ${code} before accepting connections`);
      });
      managed.process.once("error", (err: Error) => {
        finish(false, `Could not run ${this.gdbServerExe}. Check JLINK_INSTALL_DIR. ${err.message}`, true);
      });

      const timer = setTimeout(
        () => finish(false, `No readiness banner within ${timeoutMs / 1000}s from ${this.gdbServerExe}.`, true),
        timeoutMs
      );
    });
  }

  stopGDBServer(): { success: boolean; message: string } {
    const killed = this.processManager.kill(GDB_SERVER_PROCESS);
    this.gdbOutputBuffer = [];
    this.rttConnected = false;
    if (killed) this.setState(ProbeState.PROBE_CONNECTED);
    return { success: true, message: killed ? "GDB Server stopped" : "GDB Server was not running" };
  }

  async stopGDBServerAndWait(): Promise<boolean> {
    const proc = this.processManager.get(GDB_SERVER_PROCESS)?.process;
    if (!proc) return true;
    // ProcessManager gives SIGTERM three seconds before escalating to SIGKILL.
    const exited = once(proc, "exit", { signal: AbortSignal.timeout(4000) });
    this.stopGDBServer();
    return exited.then(() => true, () => false);
  }

  isGDBServerRunning(): boolean { return !!this.processManager.get(GDB_SERVER_PROCESS); }

  getGDBServerStatus(): GDBServerInfo {
    return { running: this.isGDBServerRunning(), gdbPort: this.config.gdbPort, rttTelnetPort: this.config.rttTelnetPort };
  }

  getGDBServerOutput(lines = 50): string[] { return this.gdbOutputBuffer.slice(-lines); }

  // ── Device configuration ─────────────────────────────────────────

  isDeviceConfigured(): boolean {
    return !!this.config.device && !/^unspecified$/i.test(this.config.device);
  }

  getDeviceName(): string { return this.config.device; }

  setDevice(device: string): void {
    log(`[J-Link] Device set to: ${device}`);
    this.config.device = device;
  }

  async checkDevice(device: string): Promise<string | undefined> {
    if (!device || /^unspecified$/i.test(device)) {
      return "Set a target device name from search_devices.";
    }
    const install = this.checkInstallation();
    if (!install.ok) return [install.detail, install.suggestedAction].join(" ");

    const devices = await this.listSupportedDevices();
    if (devices.length === 0) {
      return `Could not read the device list from ${this.jlinkExe}. Set JLINK_INSTALL_DIR to a J-Link installation that supports your target and restart the MCP server.`;
    }
    const name = device.toLowerCase();
    if (devices.some((entry) => entry.name.toLowerCase() === name)) return;

    const family = name.match(/^[a-z]+\d+(?:[a-z]+\d+)*/)?.[0];
    const alternatives = family ? devices
      .filter((entry) => entry.name.toLowerCase().startsWith(family))
      .slice(0, 16)
      .map((entry) => entry.name) : [];
    const suggestion = alternatives.length
      ? ` Match the full part number on the chip. Listed candidates: ${alternatives.join(", ")}.`
      : " If your part is missing, use a compatible J-Link installation.";
    return `Device ${JSON.stringify(device)} is not in the device list from ${this.jlinkExe}. ` +
      `Check the exact part number with search_devices and verify JLINK_INSTALL_DIR.${suggestion}`;
  }

  getSerialNumber(): string | undefined {
    return this.config.serialNumber;
  }

  setSerialNumber(serialNumber: string | undefined): void {
    const cleaned = serialNumber?.trim();
    this.config.serialNumber = cleaned ? cleaned : undefined;
    log(`[J-Link] Probe serial number set to ${this.config.serialNumber ?? "(cleared)"}`);
  }

  /**
   * Point the server at the firmware's RTT control block at runtime.
   *
   * Every tool that touches RTT tells people to set JLINK_RTT_ADDR, and until
   * now the only way to do that was an environment variable read at startup —
   * so a caller holding the exact value, from a symbol table it had just read,
   * had nowhere to put it. Nagging about something you give no way to supply
   * is worse than silence.
   */
  setRttControlBlockAddress(address: number): void {
    log(`[J-Link] RTT control block set to 0x${address.toString(16)}`);
    this.config.rttControlBlockAddress = address;
  }

  async listDevices(): Promise<CommandResult> {
    // Run ShowEmuList without specifying a device to see connected probes
    const args = ["-NoGui", "1"];
    return new Promise<CommandResult>((resolve) => {
      const proc = spawn(this.jlinkExe, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let stdout = "", stderr = "";
      const timer = setTimeout(() => {
        proc.kill("SIGTERM");
        resolve({ success: false, rawOutput: stdout, output: stdout, error: "Timed out" });
      }, 10000);
      proc.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
      proc.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
      proc.stdin?.on("error", () => { /* the process reports startup failure */ });
      proc.stdin?.end("ShowEmuList\nexit\n");
      proc.on("error", (err) => {
        clearTimeout(timer);
        resolve({ success: false, rawOutput: stdout, output: stdout, error: `Failed to run JLinkExe: ${err.message}` });
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        resolve({ success: code === 0, rawOutput: stdout, output: stripBoilerplate(stdout), error: stderr || undefined });
      });
    });
  }

  // ── RTT ──────────────────────────────────────────────────────────

  supportsRTT(): boolean { return true; }
  getRTTPort(): number { return this.config.rttTelnetPort; }

  getRttControlBlockAddress(): number | undefined { return this.config.rttControlBlockAddress; }

  /**
   * DHCSR bit 17 (S_HALT) is the core's own answer. Read it rather than
   * tracking what we think we last did to the target — GDB, an assistant, or
   * another tool may have stopped it since.
   */
  async isTargetRunning(): Promise<boolean | undefined> {
    const dhcsr = await this.readWord32(0xe000edf0);
    if (dhcsr === null) return undefined;
    return (dhcsr & (1 << 17)) === 0;
  }

  checkInstallation(): { ok: boolean; detail: string; suggestedAction?: string } {
    const exe = this.jlinkExe;
    // An absolute path we can test, or a bare name we are trusting to PATH.
    if (path.isAbsolute(exe)) {
      return fs.existsSync(exe)
        ? { ok: true, detail: `J-Link software found at ${this.config.installDir}` }
        : {
            ok: false,
            detail: `JLinkExe not found at ${exe}`,
            suggestedAction: "Set jlinkMcp.jlink.installDir (or JLINK_INSTALL_DIR) to your SEGGER J-Link directory.",
          };
    }

    const onPath = (process.env.PATH ?? "").split(path.delimiter)
      .some((d) => d && fs.existsSync(path.join(d, exe)));
    return onPath
      ? { ok: true, detail: `${exe} found on PATH` }
      : {
          ok: false,
          detail: "The SEGGER J-Link software is not installed, or not where this server looked.",
          suggestedAction:
            "Install the J-Link Software and Documentation Pack from " +
            "https://www.segger.com/downloads/jlink/ — it provides JLinkExe and JLinkGDBServer, which " +
            "this server drives. If it is already installed somewhere unusual, set JLINK_INSTALL_DIR " +
            "(or jlinkMcp.jlink.installDir) to that directory.",
        };
  }

  async listSupportedDevices(): Promise<SupportedDevice[]> {
    if (this.deviceCatalog) return this.deviceCatalog;

    return this.acquireLock(async () => {
      if (this.deviceCatalog) return this.deviceCatalog;

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jlink-devlist-"));
      const file = path.join(dir, "devices.txt");
      try {
        const result = await this.execRaw([`ExpDevList "${file}"`], undefined, { autoconnect: false });
        // Commander can export the list even when it cannot open a probe.
        if (result.errorCode === ProbeErrorCode.TIMEOUT || !fs.existsSync(file)) return [];
        const devices = JLinkBackend.parseDeviceList(fs.readFileSync(file, "utf8"));
        if (devices.length > 0) this.deviceCatalog = devices;
        return devices;
      } catch (err) {
        logError("Could not read the J-Link device list", err);
        return [];
      } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    });
  }

  /**
   * Parse one ExpDevList line.
   *
   *   "ST", "STM32F407IE", "Cortex-M4", {0x08000000, 0x00080000}, {0x20000000, 0x00020000}
   *   "Nordic Semi", "nRF52840_xxAA", "Cortex-M4", { {0x0, 0x100000}, {0x10001000, 0x1000} }, {0x20000000, 0x00040000}
   *
   * Half the entries carry several flash areas and nest an extra brace level,
   * so rather than match the punctuation, take the address/size numbers in
   * order: the last pair is RAM and everything before it is flash. That holds
   * for both shapes above, and for anything else with the same trailing RAM
   * convention.
   */
  static parseDeviceList(text: string): SupportedDevice[] {
    const out: SupportedDevice[] = [];
    // Split on CRLF as well as LF. J-Link writes Windows line endings on every
    // platform, and JavaScript's `.` does not match \r — it counts as a line
    // terminator — so `(.*)$` failed on every single line and the parse
    // returned nothing at all. Silently: an empty device list is exactly what
    // a J-Link with no list would produce.
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^"([^"]*)",\s*"([^"]*)",\s*"([^"]*)",\s*(.*)$/);
      if (!m) continue; // header, blank lines
      const nums = (m[4].match(/0x[0-9a-fA-F]+/g) ?? []).map((h) => parseInt(h, 16));
      if (nums.length < 2) continue;
      const ramSize = nums[nums.length - 1];
      let flashSize = 0;
      for (let i = 1; i < nums.length - 2; i += 2) flashSize += nums[i];
      const flashBase = nums.length >= 4 && nums[1] > 0 ? nums[0] : undefined;
      out.push({ manufacturer: m[1], name: m[2], core: m[3], flashSize, flashBase, ramSize });
    }
    return out;
  }

  /**
   * Re-point the probe at the RTT control block after a target reset.
   *
   * A reset does not stop the target logging, but it does stop J-Link
   * collecting. Measured on an nRF52840 across a reset, sampling the control
   * block from both sides:
   *
   *   WrOff (target writes): 582 -> 802
   *   RdOff (host reads):      0 ->   0
   *
   * The firmware was writing and 582 bytes sat unread in the buffer; the
   * probe had simply stopped draining it. Reconnecting the telnet client does
   * not help — that is downstream of the collector, not the collector itself.
   *
   * `SetRTTAddr` is the documented way back in: "In some cases J-Link cannot
   * locate the RTT buffer in known RAM. This command is used to set the exact
   * address manually." Issuing it restarts collection at that address.
   *
   *   https://kb.segger.com/J-Link_Command_Strings
   *
   * Requires knowing the address, which J-Link found for itself and does not
   * report back. Without one, say so rather than leaving a caller believing a
   * silent stream is a quiet target.
   */
  async restartRTT(): Promise<{ ok: boolean; detail: string }> {
    const addr = this.config.rttControlBlockAddress;
    if (addr === undefined) {
      return {
        ok: false,
        detail:
          "RTT collection stops at a target reset and cannot be restarted without the control " +
          "block address, which the probe finds by scanning RAM and does not report back. Set " +
          "JLINK_RTT_ADDR (or jlinkMcp.rtt.controlBlockAddress) to your firmware's _SEGGER_RTT " +
          "symbol to have this recovered automatically.",
      };
    }

    // This has to reach the GDB server, because that is the process that owns
    // the RTT telnet port and does the collecting. Sending it to a JLinkExe of
    // our own configures that process's DLL instance instead — a different
    // collector, on a probe that serves one client at a time, so it also
    // evicts the server it was meant to fix. Measured: the command ran, was
    // acknowledged, and changed nothing, with the control block still showing
    // 490 bytes written and none collected.
    if (!this.useGdb()) {
      return {
        ok: false,
        detail:
          "RTT collection can only be restarted through the GDB server, which owns the RTT port " +
          "— and no GDB client is attached to send it through. Connect one (gdb_connect) first.",
      };
    }

    const cmd = `SetRTTAddr 0x${addr.toString(16)}`;
    const r = await this.runViaGdb(`monitor exec ${cmd}`, 5000);

    return r.success
      ? { ok: true, detail: `RTT collection restarted at 0x${addr.toString(16)}` }
      : { ok: false, detail: `could not restart RTT collection: ${r.error ?? "unknown error"}` };
  }

  // ── Lifecycle ────────────────────────────────────────────────────

  dispose(): void {
    this.processManager.kill(GDB_SERVER_PROCESS);
    this.setState(ProbeState.DISCONNECTED);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
