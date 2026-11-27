import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { JLinkMcpServer } from "../../src/mcp/server";
import { GDBClient, GDBResponse } from "../../src/gdb/gdb-client";
import { repoRoot } from "../helpers";
import { parseSvd } from "../../src/svd/parser";

const SVD = path.join(repoRoot(__dirname), "test", "fixtures", "nrf52840.svd.gz");
const ok = (output = ""): GDBResponse => ({ success: true, output });
function subject(svdPath?: string) {
  const server = new JLinkMcpServer({ type: "jlink", jlink: { device: "Unspecified" } }, undefined, undefined, undefined, svdPath);
  const internal = server as any;
  const call = (name: string, args = {}) => internal.server._registeredTools[name].handler(args, {});
  return { internal, call };
}
const body = (result: any) => JSON.parse(result.content[0].text);

describe("describe_register works without hardware", () => {
  test("inherits SVD properties while preserving per-register overrides", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "svd-properties-"));
    const file = path.join(dir, "device.svd");
    try {
      fs.writeFileSync(file, `<device><name>Test</name><size>16</size><access>read-only</access><resetValue>0</resetValue>
        <peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers>
        <register><name>R</name><addressOffset>0</addressOffset></register>
        <cluster><name>C</name><addressOffset>4</addressOffset><access>write-only</access><resetValue>7</resetValue>
        <register><name>X</name><addressOffset>0</addressOffset><size>8</size></register></cluster>
        </registers></peripheral></peripherals></device>`);
      const [r, x] = parseSvd(file).peripherals[0].registers;
      assert.deepEqual([r.size, r.access, r.resetValue], [16, "read-only", 0]);
      assert.deepEqual([x.size, x.access, x.resetValue, x.address], [8, "write-only", 7, 0x40000004]);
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
    const { internal, call } = subject();
    internal.probe.isDeviceConfigured = () => true;
    internal.gdb.command = async (cmd: string) => cmd.startsWith("whatis") ? ok("type = int") :
      cmd.startsWith("print/x") ? ok("$1 = 0x20000000") : ok("$2 = 42");
    assert.equal(body(await call("read_variable", { name: "counter" })).value, "42");
    internal.gdb.command = async () => ({ success: false, output: "", error: "GDB not connected" });
    assert.equal((await call("read_variable", { name: "counter" })).isError, true);
  });
});

describe("function-name breakpoints", () => {
  function ready() {
    const s = subject();
    const placed: number[] = [];
    s.internal.probe.isDeviceConfigured = () => true;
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
    internal.gdb.command = async (cmd: string) => { commands.push(cmd); return ok("Symbols loaded"); };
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
    internal.gdb.command = async () => ({ success: false, output: "", error: "File not found" });
    await internal.gdb.loadSymbols("missing.elf");
    const result = body(await call("get_config"));
    assert.equal(result.gdb.elfFile, null);
    assert.equal(result.gdb.targetState, "unknown");
    assert.equal(result.svdPath, null);
  });
});
