import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { JLinkMcpServer } from "../../src/mcp/server";
import { GDBClient, GDBResponse } from "../../src/gdb/gdb-client";
import { repoRoot } from "../helpers";
import { parseSvd } from "../../src/svd/parser";
import { setImmediate } from "node:timers/promises";

const SVD = path.join(repoRoot(__dirname), "test", "fixtures", "nrf52840.svd.gz");
const ok = (output = ""): GDBResponse => ({ success: true, output });
function subject(svdPath?: string, device?: string) {
  const server = new JLinkMcpServer({ type: "jlink", jlink: { device } }, undefined, undefined, undefined, svdPath);
  const internal = server as any;
  internal.probe.checkInstallation = () => ({ ok: true, detail: "fake J-Link installation" });
  internal.probe.listSupportedDevices = async () => [{ name: "nRF52840_xxAA" }, { name: "GD32H779ZWT7" }];
  const call = (name: string, args = {}) => internal.server._registeredTools[name].handler(args, {});
  return { internal, call };
}
const body = (result: any) => JSON.parse(result.content[0].text);

describe("read_memory with J-Link GDB", () => {
  const args = { address: "0x20000000", length: 4 };

  test("does not implicitly attach GDB or spawn a competing Commander", async () => {
    const { internal, call } = subject(undefined, "NRF52840_XXAA");
    internal.probe.isGDBServerRunning = () => true;
    internal.gdb.connect = () => assert.fail("read must not attach GDB");
    internal.probe.execRaw = () => assert.fail("read must not start Commander");
    const result = await call("read_memory", args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /gdb_connect/);
  });

  test("reads through the connected GDB session", async () => {
    const { internal, call } = subject(undefined, "NRF52840_XXAA");
    internal.gdb.isConnected = () => true;
    internal.gdb.command = async (command: string) => {
      assert.equal(command, "x/4bx 0x20000000");
      return ok("0x20000000:\t0x01\t0x00\t0x00\t0x00");
    };
    internal.probe.execRaw = () => assert.fail("read must not start Commander");
    const result = await call("read_memory", args);
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /0x20000000: 01 00 00 00/);
  });
});

describe("Cortex-M crash reports", () => {
  function crash(regs: string, cfsr = 0x10000, stackedXpsr = 0x01000000) {
    const { internal, call } = subject(undefined, "NRF52840_XXAA");
    internal.probe.halt = async () => ok();
    internal.probe.readAllRegisters = async () => ({ success: true, rawOutput: regs });
    internal.probe.readFaultRegisters = async () => ({
      result: ok(), raw: { cfsr, hfsr: 0x40000000, dfsr: 0, mmfar: 0, bfar: 0 }, decoded: "Fault status",
    });
    const reads: number[] = [];
    internal.probe.readMemory = async (address: number) => {
      reads.push(address);
      const frame = Buffer.alloc(32);
      frame.writeUInt32LE(0x254, 24);
      frame.writeUInt32LE(stackedXpsr, 28);
      const rawOutput = `${address.toString(16)} = ${frame.toString("hex").match(/../g)!.join(" ")}`;
      return { success: true, rawOutput };
    };
    return { internal, reads, call };
  }

  test("uses MSP even when PSP is nonzero and resolves the stacked PC with the ELF", async () => {
    const { internal, reads, call } = crash("IPSR = 003, LR = FFFFFFF9, MSP = 20000100, PSP = 20000200");
    internal.gdb.getStatus = () => ({ targetState: "halted", elfFile: "build.elf" });
    internal.gdb.inspectStopped = async (command: string) => {
      if (command === "frame apply level 0 info frame") {
        return ok("saved pc = 0xfffffff9\nPrevious frame's sp is 0x20000110");
      }
      assert.equal(command, "info line *0x00000254");
      return ok('Line 203 of "src/fixture.c" starts at address 0x250 <crash_unaligned+32>.');
    };
    const text = (await call("diagnose_crash")).content[0].text;
    assert.deepEqual(reads, [0x20000110]);
    assert.match(text, /Faulting instruction at PC=0x00000254/);
    assert.match(text, /Source: Line 203 of "src\/fixture.c".*crash_unaligned/);
  });

  test("reads the integer frame at PSP for an extended exception and labels imprecise faults", async () => {
    const { reads, call } = crash("IPSR = 003, LR = FFFFFFED, MSP = 20000100, PSP = 20000200", 0x400);
    const text = (await call("diagnose_crash")).content[0].text;
    assert.deepEqual(reads, [0x20000200]);
    assert.match(text, /PSP=0x20000200.*extended frame/);
    assert.match(text, /Stacked PC=0x00000254/);
    assert.match(text, /load the matching debug ELF/);
  });

  test("uses the interrupted handler's MSP with OpenOCD register and word dumps", async () => {
    const { internal, call } = crash("(14) lr (/32): 0xfffffff1\n(17) msp (/32): 0x20000100\n(18) psp (/32): 0x20000200\n(16) xpsr (/32): 0x01000003");
    internal.probe.readMemory = async (address: number) => {
      assert.equal(address, 0x20000100);
      return { success: true, rawOutput:
        "0x20000100: 00000001 00000000 00000000 00000000 \r\n0x20000110: 00000000 00000000 00000254 0100000f \r\n" };
    };
    const text = (await call("diagnose_crash")).content[0].text;
    assert.match(text, /R0\s+= 0x00000001/);
    assert.match(text, /Faulting instruction at PC=0x00000254/);
  });

  test("rejects stale status, unavailable EXC_RETURN, stacking errors and invalid frames", async () => {
    for (const [regs, cfsr, expected] of [
      ["IPSR = 000, LR = FFFFFFF9, MSP = 20000100", 0x10000, /no active exception/],
      ["IPSR = 003, LR = 00001234, MSP = 20000100", 0x10000, /no supported EXC_RETURN/],
      ["IPSR = 003, LR = FFFFFFF9, MSP = 20000100", 0x1000, /error stacking/],
    ] as const) {
      const { reads, call } = crash(regs, cfsr);
      assert.match((await call("diagnose_crash")).content[0].text, expected);
      assert.deepEqual(reads, []);
    }
    const { call } = crash("IPSR = 003, LR = FFFFFFF1, MSP = 20000100", 0x10000);
    assert.match((await call("diagnose_crash")).content[0].text, /do not match the expected exception frame/);
  });
});

describe("hardware watchpoints and task snapshots", () => {
  function haltedSession() {
    const { internal, call } = subject();
    internal.gdb.isConnected = () => true;
    return { gdb: internal.gdb, call };
  }

  test("supports typed addresses and variable paths, and removes a software fallback", async () => {
    const { gdb, call } = haltedSession();
    const commands: string[] = [];
    gdb.commandUnqueued = async (command: string) => {
      commands.push(command);
      if (command === "watch -location state.error") return ok("Watchpoint 9: -location state.error");
      return ok(command.startsWith("watch") ? "Hardware watchpoint 7: -location" : "");
    };
    assert.match((await call("set_watchpoint", { address: "0x20000100", size: 2 })).content[0].text, /Hardware watchpoint 7/);
    assert.equal((await call("set_watchpoint", { name: "state.error" })).isError, true);
    assert.equal((await call("set_watchpoint", { address: "0x20000101", size: 2 })).isError, true);
    assert.equal((await call("set_watchpoint", { name: "run()" })).isError, true);
    assert.deepEqual(commands, ["watch -location *(unsigned short *)0x20000100", "watch -location state.error", "delete 9"]);
  });

  test("returns the selected task and top frames without consuming the watchpoint stop", async () => {
    const { gdb, call } = haltedSession();
    gdb.proc = {};
    gdb.connected = true;
    gdb.handleOutput('*stopped,reason="watchpoint-trigger",wpt={number="7",exp="state.error"},value={old="1",new="2"},frame={func="update"}\n');
    gdb.commandUnqueued = async (command: string, _timeout: number, preserve: boolean) => {
      assert.equal(preserve, true);
      if (command === "info threads") return ok('  Id   Target Id     Frame\n* 1    "control"     update ()\n  2    "IDLE"        idle ()');
      assert.equal(command, "bt 8");
      return ok("#0 update () at control.c:42\n#1 control_task () at control.c:68");
    };
    const snapshot = (await call("freertos_snapshot")).content[0].text;
    assert.match(snapshot, /\* 1.*control.*update/);
    assert.match(snapshot, /2.*IDLE.*idle/);
    const stop = (await call("gdb_wait")).content[0].text;
    assert.match(stop, /watchpoint #7 on state\.error \(1 -> 2\)/);
    assert.match(stop, /#1 control_task/);
    gdb.handleOutput("*running,thread-id=\"all\"\n");
    assert.equal((await call("freertos_snapshot")).isError, true);
  });
});

describe("clear_breakpoints", () => {
  test("reports failed debugger deletion even when hardware cleanup succeeds", async () => {
    const { internal, call } = subject(undefined, "NRF52840_XXAA");
    internal.probe.clearBreakpoints = async () => ({ ...ok(), success: false, error: "Cannot remove breakpoint 1" });
    internal.probe.disarmDebugState = async () => ({ ok: true, detail: "debug hardware disarmed" });
    const result = await call("clear_breakpoints");
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /cleanup incomplete.*Cannot remove breakpoint 1/);
  });

  test("reports hardware cleanup failures and gives the resume instruction after a successful retry", async () => {
    const { internal, call } = subject(undefined, "NRF52840_XXAA");
    internal.probe.clearBreakpoints = async () => ok();
    internal.probe.disarmDebugState = async () => ({ ok: false, detail: "could not disarm FP_COMP0" });
    const result = await call("clear_breakpoints");
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /could not disarm FP_COMP0/);
    internal.probe.disarmDebugState = async () => ({ ok: true, detail: "debug hardware disarmed" });
    assert.match((await call("clear_breakpoints")).content[0].text, /Breakpoints cleared.*Use resume/);
  });
});

describe("J-Link target selection", () => {
  test("rejects an unknown device and keeps the previous selection", async () => {
    const { call } = subject();
    assert.equal((await call("set_device", { device: "NRF52840_XXAA" })).isError, undefined);
    const result = await call("set_device", { device: "GD32H779XW" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /GD32H779XW.*JLINK_INSTALL_DIR/);
    assert.match(result.content[0].text, /Listed candidates: GD32H779ZWT7/);
    assert.equal(body(await call("get_config")).device, "NRF52840_XXAA");
  });

  test("blocks raw commands, GDB startup and flashing for an unsupported startup device", async () => {
    const { internal, call } = subject(undefined, "GD32H779XW");
    const unexpectedHardware = () => { throw new Error("must not access the target"); };
    internal.probe.executeRaw = unexpectedHardware;
    internal.probe.flash = unexpectedHardware;
    internal.probe.startGDBServer = unexpectedHardware;
    for (const [name, args] of [
      ["probe_command", { commands: ["connect"] }],
      ["gdb_server_start", {}],
      ["flash", { filePath: "firmware.hex" }],
    ] as const) {
      const result = await call(name, args);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /GD32H779XW.*JLINK_INSTALL_DIR/);
    }
  });

  test("blocks raw selector dialogs and unknown raw device names", async () => {
    const { internal, call } = subject(undefined, "NRF52840_XXAA");
    internal.probe.withPreflight = () => { throw new Error("must not spawn Commander"); };
    for (const commands of [
      ["Connect\nDevice ?"],
      ["SelPrb USB"],
      ["USB"],
      ["IP"],
      ["Device GD32H779XW"],
      ["exec device=GD32H779XW"],
    ]) {
      const result = await call("probe_command", { commands });
      assert.equal(result.isError, true, commands.join(", "));
      assert.match(result.content[0].text, /search_devices|set_serial_number/);
    }
  });
});

describe("describe_register works without hardware", () => {
  test("inherits SVD properties while preserving per-register overrides", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "svd-properties-"));
    const file = path.join(dir, "device.svd");
    try {
      fs.writeFileSync(file, `<device><name>Test</name><size>16</size><access>read-only</access><resetValue>0</resetValue>
        <peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers>
        <register><name>R</name><addressOffset>0</addressOffset><readAction>clear</readAction></register>
        <cluster><name>C</name><addressOffset>4</addressOffset><access>write-only</access><resetValue>7</resetValue>
        <register><name>X</name><addressOffset>0</addressOffset><size>8</size>
        <fields><field><name>F</name><readAction>modify</readAction></field></fields></register></cluster>
        </registers></peripheral></peripherals></device>`);
      const [r, x] = parseSvd(file).peripherals[0].registers;
      assert.deepEqual([r.size, r.access, r.resetValue], [16, "read-only", 0]);
      assert.deepEqual([x.size, x.access, x.resetValue, x.address], [8, "write-only", 7, 0x40000004]);
      assert.equal(r.hasReadAction, true);
      assert.equal(x.hasReadAction, true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test("returns register address, access and field enums from real SVD", async () => {
    const { internal, call } = subject(SVD);
    internal.probe.readMemory = async () => { throw new Error("must not access hardware"); };
    internal.probe.halt = async () => { throw new Error("must not halt"); };
    const result = body(await call("describe_register", { peripheral: "UARTE0", register: "ENABLE" }));
    assert.equal(result.address, "0x40002500");
    assert.equal(result.size, 32);
    assert.equal(result.access, "read-write");
    assert.equal(result.resetValue, "0x00000000");
    assert.equal(result.fields.find((f: any) => f.name === "ENABLE").enums.find((e: any) => e.name === "Enabled").value, 8);
  });
  test("resolves clustered short names and returns an actionable miss", async () => {
    const { call } = subject(SVD);
    assert.equal(body(await call("describe_register", { peripheral: "FICR", register: "PART" })).address, "0x10000100");
    assert.equal((await call("describe_register", { peripheral: "FICR", register: "NO_SUCH_REGISTER" })).isError, true);
  });
  test("reports missing SVD rather than requesting a probe", async () => {
    const result = await subject().call("describe_register", { peripheral: "GPIO", register: "OUT" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /set_svd_path/);
  });
});

describe("bounded variable reads through existing GDB", () => {
  test("returns address, type and value with print limits", async () => {
    const client = new GDBClient();
    const sent: string[] = [];
    client.command = async cmd => {
      sent.push(cmd);
      if (cmd.startsWith("whatis")) return ok("type = unsigned int");
      if (cmd.startsWith("print/x")) return ok("$1 = 0x20000100");
      return ok("$2 = 1200");
    };
    const result = await client.readVariable("motor_speed");
    assert.equal(result.success, true);
    assert.deepEqual(result.variable, { name: "motor_speed", address: "0x20000100", type: "unsigned int", value: "1200", truncated: false });
    assert.match(sent[2], /-elements 16 -max-depth 3 -- motor_speed$/);
  });
  test("allows member/index paths but refuses function calls and command injection", async () => {
    const client = new GDBClient();
    let calls = 0;
    client.command = async () => { calls++; return ok("$1 = 0"); };
    for (const name of ["state.error", "buffer[0]", "state->items[2]", "App::counter"]) {
      assert.equal((await client.readVariable(name)).success, true, name);
    }
    const before = calls;
    for (const name of ["f()", "i++", "x=1", "x\ncontinue", "x; quit", "", "a".repeat(257)]) {
      assert.equal((await client.readVariable(name)).success, false, name);
    }
    assert.equal(calls, before, "invalid requests must not reach GDB");
  });
  test("bounds large values and tolerates an address-less register variable", async () => {
    const client = new GDBClient();
    client.command = async cmd => cmd.startsWith("whatis") ? ok("type = char [1024]") :
      cmd.startsWith("print/x") ? { success: false, output: "", error: "Address unavailable" } : ok("$1 = " + "x".repeat(300));
    const result = (await client.readVariable("buffer", 128)).variable!;
    assert.equal(result.address, null);
    assert.equal(result.value.length, 128);
    assert.equal(result.truncated, true);
    assert.equal((await client.readVariable("buffer", 1)).success, false);
  });
  test("propagates missing symbols, unavailable memory and running-target errors", async () => {
    const client = new GDBClient();
    client.command = async () => ({ success: false, output: "", error: "No symbol motor_speed" });
    assert.equal((await client.readVariable("motor_speed")).error, "No symbol motor_speed");
    client.command = async cmd => cmd.startsWith("whatis") ? ok("type = int") :
      cmd.startsWith("print/x") ? ok("$1 = 0x20000000") : { success: false, output: "", error: "Target is running" };
    assert.equal((await client.readVariable("motor_speed")).error, "Target is running");
  });
  test("MCP exposes the structured value and flags GDB failure", async () => {
    const { internal, call } = subject(undefined, "NRF52840_XXAA");
    internal.gdb.command = async (cmd: string) => cmd.startsWith("whatis") ? ok("type = int") :
      cmd.startsWith("print/x") ? ok("$1 = 0x20000000") : ok("$2 = 42");
    assert.equal(body(await call("read_variable", { name: "counter" })).value, "42");
    internal.gdb.command = async () => ({ success: false, output: "", error: "GDB not connected" });
    assert.equal((await call("read_variable", { name: "counter" })).isError, true);
  });
});

describe("function-name breakpoints", () => {
  function ready() {
    const s = subject(undefined, "NRF52840_XXAA");
    const placed: number[] = [];
    s.internal.probe.setBreakpoint = async (address: number) => { placed.push(address); return ok(); };
    s.internal.gdb.isConnected = () => true;
    s.internal.gdb.command = async (cmd: string) => cmd.startsWith("info address")
      ? ok('Symbol "main" is a function at address 0x08001234.') : ok("main in section .text");
    return { ...s, placed };
  }
  test("resolves the function before using the existing breakpoint backend", async () => {
    const { call, placed } = ready();
    assert.match((await call("set_breakpoint", { symbol: "main" })).content[0].text, /0x8001234.*main/);
    assert.deepEqual(placed, [0x08001234]);
  });
  test("preserves address-based calls", async () => {
    const { call, placed } = ready();
    await call("set_breakpoint", { address: "0x08000044" });
    assert.deepEqual(placed, [0x08000044]);
  });
  test("ambiguous, malformed and unknown inputs never place a breakpoint", async () => {
    const { internal, call, placed } = ready();
    for (const args of [{}, { symbol: "main", address: "0x44" }, { address: "0x44junk" }, { symbol: "main\ncontinue" }]) {
      assert.equal((await call("set_breakpoint", args)).isError, true);
    }
    internal.gdb.command = async () => ({ success: false, output: "", error: "No symbol main" });
    assert.equal((await call("set_breakpoint", { symbol: "main" })).isError, true);
    assert.deepEqual(placed, []);
  });
  test("refuses a running target without pausing it to resolve a symbol", async () => {
    const { internal, call, placed } = ready();
    internal.gdb.targetRunning = true;
    internal.gdb.command = async () => { throw new Error("must not issue GDB commands"); };
    assert.equal((await call("set_breakpoint", { symbol: "main" })).isError, true);
    assert.deepEqual(placed, []);
  });
});

describe("get_config includes debugging context without accessing the target", () => {
  test("tracks symbol loading, source paths and last-known execution state", async () => {
    const { internal, call } = subject(SVD);
    const commands: string[] = [];
    internal.gdb.commandUnqueued = async (cmd: string) => { commands.push(cmd); return ok("Symbols loaded"); };
    internal.gdb.isConnected = () => true;
    internal.gdb.lastConnectParams = { host: "localhost", port: 2331 };
    await internal.gdb.loadSymbols('C:\\Project Files\\firmware.elf');
    assert.equal(commands[0], 'file "C:\\\\Project Files\\\\firmware.elf"');
    internal.gdb.targetRunning = true;
    const result = body(await call("get_config"));
    assert.deepEqual(result.gdb, { connected: true, targetState: "running", elfFile: 'C:\\Project Files\\firmware.elf' });
    assert.equal(internal.gdb.lastConnectParams.elfFile, result.gdb.elfFile);
    assert.equal(result.svdPath, SVD);
    assert.equal(result.svdDevice, "nrf52840");
    assert.equal(result.svdError, null);
    assert.equal(commands.length, 1, "get_config must not query the target");
  });
  test("a failed ELF load does not replace the known path", async () => {
    const { internal, call } = subject();
    internal.gdb.commandUnqueued = async () => ({ success: false, output: "", error: "File not found" });
    await internal.gdb.loadSymbols("missing.elf");
    const result = body(await call("get_config"));
    assert.equal(result.gdb.elfFile, null);
    assert.equal(result.gdb.targetState, "unknown");
    assert.equal(result.svdPath, null);
  });
});

describe("J-Link programming", () => {
  test("waits for probe release and restores GDB before a queued erase", async () => {
    const { internal, call } = subject(undefined, "NRF52840_XXAA");
    const events: string[] = [];
    let running = true;
    internal.probe.isGDBServerRunning = () => running;
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    internal.probe.stopGDBServerAndWait = async () => {
      events.push("stop");
      running = false;
      await released;
      return true;
    };
    internal.probe.startGDBServer = async () => { events.push("ready"); running = true; return { success: true }; };
    internal.probe.flash = async () => { events.push("flash"); throw new Error("file could not be read"); };
    internal.probe.erase = async () => { events.push("erase"); return { success: true }; };
    const flash = call("flash", { filePath: "firmware.hex" });
    const erase = call("erase");
    await setImmediate();
    assert.deepEqual(events, ["stop"]);
    release();
    const result = await flash;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /file could not be read[\s\S]*Restored: GDB server/);
    assert.equal((await erase).isError, undefined);
    assert.deepEqual(events, ["stop", "flash", "ready", "stop", "erase", "ready"]);
  });

  test("reports ELF download failure and keeps file/load consecutive in the GDB queue", async () => {
    const { internal, call } = subject();
    const commands: Array<[string, number?]> = [];
    let finishFile!: () => void;
    const fileLoaded = new Promise<void>(resolve => { finishFile = resolve; });
    internal.gdb.commandUnqueued = async (cmd: string, timeout?: number) => {
      commands.push([cmd, timeout]);
      if (cmd === 'file "one.elf"') await fileLoaded;
      return cmd === "load" ? { success: false, output: "Loading section .text", error: "Download timed out" } : ok();
    };
    const flash = call("gdb_load", { elfFile: "one.elf", flash: true });
    await setImmediate();
    const symbols = internal.gdb.loadSymbols("two.elf");
    finishFile();
    const result = await flash;
    await symbols;
    assert.deepEqual(commands, [['file "one.elf"', 10000], ["load", 60000], ['file "two.elf"', 10000]]);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Flash failed: Download timed out/);
  });
});

describe("batched J-Link peripheral reads", () => {
  const base = 0x40000000;
  function setup(registers: Array<{ name: string; offset: number; size?: number; hasReadAction?: boolean }>) {
    const { internal, call } = subject(undefined, "NRF52840_XXAA");
    internal.svd.unavailableReason = () => undefined;
    internal.svd.findPeripheral = () => ({ name: "P", baseAddress: base, registers: registers.map(reg => ({
      access: "read-only", size: 32, fields: [], ...reg, address: base + reg.offset,
    })) });
    const reads: number[][] = [];
    internal.probe.execRaw = async (commands: string[]) => {
      const match = commands[0].match(/mem(8|16|32) 0x([0-9a-f]+), ([0-9a-f]+)/)!;
      const address = parseInt(match[2], 16), length = parseInt(match[3], 16) * Number(match[1]) / 8;
      reads.push([address - base, length]);
      const value = (address - base).toString(16).padStart(2, "0");
      const line = `${address.toString(16)} = ${value} 00 00 00`;
      const next = `${(address + 4).toString(16)} = AB 00 00 00`;
      return { success: true, rawOutput: length === 8 ? `${line}\n${next}` : length === 2 ? `${address.toString(16)} = 0010` : line };
    };
    return { internal, call, reads };
  }

  test("combines consecutive words without spanning a read action, different widths or a gap", async () => {
    const { call, reads } = setup([
      { name: "A", offset: 0 }, { name: "B", offset: 4 }, { name: "C", offset: 8, hasReadAction: true },
      { name: "D", offset: 12 }, { name: "E", offset: 16, size: 16 }, { name: "F", offset: 24 },
      { name: "G", offset: 32 },
    ]);
    const result = await call("read_peripheral", { peripheral: "P" });
    assert.deepEqual(reads, [[0, 8], [8, 4], [12, 4], [16, 2], [24, 4], [32, 4]]);
    assert.match(result.content[0].text, /A @ 0x40000000 = 0x00000000[\s\S]*B @ 0x40000004 = 0x000000AB/);
  });

  test("rejects a malformed block without repeating any register read", async () => {
    const { internal, call, reads } = setup([{ name: "A", offset: 0 }, { name: "B", offset: 4 }]);
    const readMemory = internal.probe.execRaw;
    internal.probe.execRaw = async (commands: string[]) => {
      const result = await readMemory(commands);
      return commands[0].endsWith(", 2") ? { ...result, rawOutput: result.rawOutput.replace("40000004", "40000008") } : result;
    };
    const result = await call("read_peripheral", { peripheral: "P" });
    assert.deepEqual(reads, [[0, 8]]);
    assert.match(result.content[0].text, /B: could not read/);
    assert.doesNotMatch(result.content[0].text, /B @/);
  });
});


describe("MMIO tool and SVD trust boundary", () => {
  function setup() {
    const s = subject(undefined, "NRF52840_XXAA");
    s.internal.probe.execRaw = async () => ({ success: true, rawOutput: "58024444 = 00000000", output: "" });
    return s;
  }
  test("real zero is unverified; raw is opt-in", async () => {
    const { call } = setup();
    const r = body(await call("read_mmio", { address: "0x58024444", width: 32 }));
    assert.equal(r.value, "0x00000000");
    assert.equal(r.confidence, "unverified");
    assert.equal(r.rawOutput, undefined);
    assert.deepEqual(r.commands, ["mem32 0x58024444, 1"]);
  });
  test("snapshot mismatch fails, match is qualified, and MMIO is read once", async () => {
    for (const value of ["00", "10"]) {
      const { internal, call } = setup();
      let reads = 0;
      internal.probe.execRaw = async () => { reads++; return { success: true, rawOutput: "58024444 = 00000000", output: "" }; };
      internal.probe.readMemory = async () => ({ success: true, rawOutput: `20000000 = ${value} 00 00 00`, output: "" });
      const r = body(await call("read_mmio", { address: "0x58024444", width: 32, verify: true, snapshotAddress: "0x20000000", includeRaw: true }));
      assert.equal(reads, 1);
      assert.deepEqual(r.cpuValues, [value === "00" ? "0x00000000" : "0x00000010"]);
      assert.equal(r.confidence, value === "00" ? "snapshot-matched" : "conflicting");
      assert.equal(r.success, value === "00");
      if (value === "10") assert.equal(r.errorCode, "MMIO_READ_MISMATCH");
      assert.match(r.rawOutput, /58024444/);
    }
  });
  test("verify without snapshot fails before hardware access", async () => {
    const { internal, call } = setup();
    internal.probe.execRaw = () => assert.fail("must not read");
    assert.equal((await call("read_mmio", { address: "0x58024444", width: 32, verify: true })).isError, true);
  });
  test("failed SVD read containing plausible data is not decoded", async () => {
    const { internal, call } = setup();
    internal.svd.unavailableReason = () => undefined;
    internal.svd.findRegister = () => ({ name: "R", address: 0x58024444, size: 32, fields: [] });
    internal.probe.execRaw = async () => ({ success: false, rawOutput: "58024444 = 00000000", error: "bus fault", output: "" });
    const r = await call("decode_register", { peripheral: "P", register: "R" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /bus fault/);
    assert.doesNotMatch(r.content[0].text, /= 0x00000000/);
  });
});
