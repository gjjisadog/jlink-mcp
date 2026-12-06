import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { HilClient, hex, word32, record } from "./harness/mcp-client";

// This suite never flashes or resets. Use only a bench board safe to halt.
// Snapshot entries must be firmware-produced, stable, packed uint32_t values.
const enabled = process.env.HIL_GD32H779 === "1";
const registers = [
  { name: "RCU_APB2EN", address: 0x58024444, expected: 0x10, mask: 0x10 },
  { name: "USART0_CTL0", address: 0x40011000, expected: 0x801d, mask: 0xffffffff },
  { name: "USART0_BAUD", address: 0x4001100c, expected: 0x14, mask: 0xffffffff },
];

describe("GD32H779 — byte/word/monitor/CPU snapshot comparison", { skip: !enabled && "requires HIL_GD32H779=1" }, () => {
  const hil = new HilClient("s03-gd32h779-mmio");
  const snapshots = (process.env.GD32_MMIO_SNAPSHOTS ?? "").split(",");
  before(async () => {
    assert.equal(snapshots.length, 3, "GD32_MMIO_SNAPSHOTS must contain three firmware RAM addresses");
    assert.ok(snapshots.every(a => /^0x[0-9a-f]{8}$/i.test(a)), "invalid snapshot addresses");
    assert.ok(process.env.GD32_JLINK_DEVICE, "provide exact J-Link GD32H779 device name");
    await hil.start({ env: { JLINK_DEVICE: process.env.GD32_JLINK_DEVICE!, JLINK_RTT_ADDR: "" } });
  });
  after(async () => { await hil.stop(); });

  test("compares all four paths and reports the sample state", async () => {
    const direct: string[] = [];
    for (let i = 0; i < registers.length; i++) {
      const reg = registers[i];
      const bytes = await hil.expectOk("read_memory", { address: hex(reg.address), length: 4 });
      const word = JSON.parse(await hil.expectOk("read_mmio", {
        address: hex(reg.address), width: 32, count: 1, verify: true,
        snapshotAddress: snapshots[i], includeRaw: true,
      }));
      record(`gd32-${reg.name}-commander.json`, JSON.stringify({ bytes, word }, null, 2));
      assert.equal(word.confidence, "snapshot-matched");
      assert.equal(word.transport, "jlink-commander");
      assert.equal(word.targetState, "unknown");
      assert.equal(word32(bytes), Number(word.value));
      assert.equal((Number(word.value) & reg.mask) >>> 0, reg.expected);
      direct.push(word.value);
    }
    // Explicitly intrusive phase. The opt-in test is only for a safe bench board.
    await hil.expectOk("gdb_connect");
    await hil.expectOk("halt");
    for (let i = 0; i < registers.length; i++) {
      const reg = registers[i];
      const monitor = JSON.parse(await hil.expectOk("read_mmio", {
        address: hex(reg.address), width: 32, count: 1, verify: true,
        snapshotAddress: snapshots[i], includeRaw: true,
      }));
      record(`gd32-${reg.name}-monitor.json`, JSON.stringify(monitor, null, 2));
      assert.equal(monitor.value, direct[i]);
      assert.equal(monitor.confidence, "snapshot-matched");
      assert.equal(monitor.transport, "jlink-gdb");
      assert.equal(monitor.targetState, "halted");
    }
  });
});
