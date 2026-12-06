import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { JLinkBackend } from "../../src/probe/jlink";
import { ProcessManager } from "../../src/utils/process-manager";

function setup(rawOutput = "58024444 = 00000010", success = true) {
  const probe = new JLinkBackend({ device: "GD32H779ZWT7" }, new ProcessManager());
  const commands: string[][] = [];
  (probe as any).execRaw = async (cmds: string[], _speed: unknown, opts: unknown) => {
    commands.push(cmds);
    assert.deepEqual(opts, { attachOnly: true });
    return { success, rawOutput, output: "", error: success ? undefined : "bus fault" };
  };
  return { probe, commands };
}

describe("width-specific MMIO", () => {
  for (const [width, dump, expected] of [[8, "10", "0x10"], [16, "801D", "0x801d"], [32, "00000000", "0x00000000"]] as const) {
    test(`${width}-bit Commander and little-endian parsing`, async () => {
      const { probe, commands } = setup(`J-Link>58024444 = ${dump}\r\n`);
      const r = await probe.readMmio(0x58024444, width);
      assert.deepEqual(r.values, [expected]);
      assert.equal(r.success, true);
      assert.deepEqual(commands, [[`mem${width} 0x58024444, 1`]]);
      assert.equal(r.targetState, "unknown");
    });
  }
  for (const [raw, success, code] of [
    ["58024444 = 00000000", false, "MMIO_READ_FAILED"],
    ["58024448 = 00000010", true, "MMIO_ADDRESS_MISMATCH"],
    ["58024444 = 00 00", true, "MMIO_LENGTH_MISMATCH"],
    ["58024444 = 00000010 00000020", true, "MMIO_LENGTH_MISMATCH"],
    ["58024444 = 00000010\n58024444 = 00000010", true, "MMIO_ADDRESS_MISMATCH"],
    ["unreadable", true, "MMIO_LENGTH_MISMATCH"],
  ] as const) {
    test(`rejects ${code}: ${raw}`, async () => {
      const { probe, commands } = setup(raw, success);
      const r = await probe.readMmio(0x58024444, 32);
      assert.equal(r.success, false);
      assert.equal(r.errorCode, code);
      assert.deepEqual(r.values, []);
      assert.equal(commands.length, 1);
    });
  }
  test("count is in hex items and zone is explicit", async () => {
    const { probe, commands } = setup();
    await probe.readMmio(0x58024444, 32, 16, "AP2");
    assert.deepEqual(commands, [["mem32 AP2:0x58024444, 10"]]);
  });
  test("rejects alignment, overflow, fractional counts and command injection before I/O", async () => {
    const { probe, commands } = setup();
    for (const [address, width, count, zone] of [[1, 32, 1], [0xfffffffc, 32, 2], [0, 16, 1.5], [0, 32, 1, "AP2\nreset"]] as const)
      assert.equal((await probe.readMmio(address, width, count, zone)).success, false);
    assert.equal(commands.length, 0);
  });
  test("busy GDB server is never displaced", async () => {
    const { probe, commands } = setup();
    probe.isGDBServerRunning = () => true;
    assert.equal((await probe.readMmio(0x58024444, 32)).errorCode, "PROBE_BUSY");
    assert.equal(commands.length, 0);
  });
  test("GDB uses monitor per item and preserves raw responses", async () => {
    const { probe, commands } = setup();
    const sent: string[] = [];
    probe.setGdbBridge({ isConnected: () => true, getStatus: () => ({ targetState: "halted" }),
      command: async () => assert.fail("must use non-pausing read"),
      inspectStopped: async cmd => {
        sent.push(cmd);
        return { success: true, output: `Reading from address ${cmd.split(" ").pop()} (Data = 0x0000801D)` };
      } });
    const r = await probe.readMmio(0x40011000, 32, 2);
    assert.deepEqual(sent, ["monitor memU32 0x40011000", "monitor memU32 0x40011004"]);
    assert.deepEqual(r.values, ["0x0000801d", "0x0000801d"]);
    assert.match(r.rawOutput, /Reading from address/);
    assert.equal(r.transport, "jlink-gdb");
    assert.equal(commands.length, 0);
  });
  test("running GDB target is refused without sending any command", async () => {
    const { probe, commands } = setup();
    probe.setGdbBridge({ isConnected: () => true, getStatus: () => ({ targetState: "running" }), command: async () => assert.fail("must not pause") });
    const r = await probe.readMmio(0x40011000, 32);
    assert.equal(r.success, false);
    assert.equal(r.targetState, "running");
    assert.equal(commands.length, 0);
  });
});


describe("GDB monitor response validation", () => {
  for (const [output, success, code] of [
    ["Reading from address 0x40011004 (Data = 0x10)", true, "MMIO_ADDRESS_MISMATCH"],
    ["Reading from address 0x40011000 (Data = 0x100)", true, "MMIO_LENGTH_MISMATCH"],
    ["Reading from address 0x40011000 (Data = 0x00)", false, "MMIO_READ_FAILED"],
    ["", true, "MMIO_LENGTH_MISMATCH"],
  ] as const) {
    test(`rejects ${code}: ${output}`, async () => {
      const { probe, commands } = setup();
      let monitorReads = 0;
      probe.setGdbBridge({ isConnected: () => true, getStatus: () => ({ targetState: "halted" }),
        command: async () => assert.fail("must not use ordinary command"),
        inspectStopped: async () => { monitorReads++; return { success, output }; } });
      const r = await probe.readMmio(0x40011000, 8);
      assert.equal(r.success, false);
      assert.equal(r.errorCode, code);
      assert.equal(monitorReads, 1);
      assert.deepEqual(r.values, []);
      assert.equal(commands.length, 0);
    });
  }
});
