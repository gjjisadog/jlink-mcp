import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import { JLinkMcpServer } from "../../src/mcp/server";
import { ProbeErrorCode } from "../../src/probe/backend";
import * as unlock from "../../src/probe/unlock";
import { repoRoot } from "../helpers";

const firmware = path.join(repoRoot(__dirname), "test", "hil", "fixture", "fixture.hex");

function subject(device: string, serialNumber: string | undefined = "123") {
  const server = new JLinkMcpServer({ type: "jlink", jlink: { device, serialNumber, installDir: "/mock/SEGGER" } });
  const internal = server as any;
  const probe = internal.probe;
  probe.checkInstallation = () => ({ ok: true });
  probe.listSupportedDevices = async () => [{ name: device, flashBase: 0x08000000 }];
  const call = (name: string, args: object = {}) => internal.server._registeredTools[name].handler(args, {});
  return { probe, call };
}

describe("target recovery", () => {
  test("routes exact subfamilies and excludes adjacent families with different security", () => {
    for (const [device, family] of Object.entries({
      STM32F407VG: "STM32F4", STM32F746ZG: "STM32F72_F73_F74_F75", STM32F767ZI: "STM32F76_F77",
      STM32G0B1RE: "STM32G0x1", STM32H745XI_M4: "STM32H745_47_55_57", STM32L476RG: "STM32L4",
      STM32WB55RG: "STM32WB", STM32WL55JC: "STM32WL", STM32U585AI: "STM32U5",
      GD32F303RC: "GD32", GD32F403VG: "GD32", AT32F407VG: "AT32", AT32F403ACGT7: "AT32",
      nRF52840_xxAA: "nRF52840", EFM32G210F128: "EFM32Gxxx", LPC54608J512: "LPC5460x",
      LM3S6965: "LM3Sxxx", MKL25Z128xxx4: "Kinetis",
    })) assert.equal(unlock.unlockMethod(device)?.family, family, device);
    for (const device of ["STM32H723ZG", "STM32WB09KE", "STM32WBA55CG", "STM32WL33K8",
      "GD32F450ZG", "AT32F403CG", "nRF52833_xxAA", "LPC54628", "EFM32GG11", "Cortex-M4"]) {
      assert.equal(unlock.unlockMethod(device), undefined, device);
    }
  });

  test("support lookup, omitted consent and ordinary flash never call recovery", async (t) => {
    const { call, probe } = subject("STM32F407VG");
    const access = t.mock.method(unlock, "nativeAccess");
    probe.flash = async () => ({ success: false, error: "TARGET_LOCKED", output: "", rawOutput: "" });
    assert.match((await call("unlock_support")).content[0].text, /DevPro/);
    assert.equal((await call("unlock_target")).isError, true);
    assert.equal((await call("flash", { filePath: firmware })).isError, true);
    assert.equal(access.mock.callCount(), 0);
  });

  test("confirmed flash unlocks once, verifies the same probe, then programs once", async (t) => {
    const { call, probe } = subject("STM32F407VG");
    const steps: string[] = [];
    t.mock.method(unlock, "nativeAccess", async (_config: unknown, serial: string, allow: boolean, base: number) => {
      assert.equal(serial, "123");
      assert.equal(allow, false);
      assert.equal(base, 0x08000000);
      steps.push("check");
      return steps.length === 1 ? "locked" : "accessible";
    });
    t.mock.method(unlock, "provisionerUnlock", async (_config: unknown, serial: string, family: string) => {
      assert.equal(serial, "123");
      assert.equal(family, "STM32F4");
      steps.push("unlock");
    });
    probe.execRaw = async (cmd: string[], _speed: number, opts: { serial: string }) => {
      assert.equal(opts.serial, "123");
      assert.ok(cmd.includes('loadfile "' + firmware + '"'));
      steps.push("flash");
      return { success: true, rawOutput: 'Downloading file [image.hex]...\nO.K.\n' };
    };
    assert.match((await call("flash", { filePath: firmware, allowMassErase: true })).content[0].text, /Recovered.*Flashed/);
    assert.deepEqual(steps, ["check", "unlock", "check", "flash"]);
  });

  test("unreachable, invalid inputs and ambiguous probes cannot start automatic recovery", async (t) => {
    const { call, probe } = subject("LM3S6965");
    const check = t.mock.method(unlock, "nativeAccess", async () => "unreachable");
    probe.execRaw = () => assert.fail("unexpected Commander invocation");
    for (const args of [{ filePath: firmware + ".missing" }, { filePath: firmware, baseAddress: "010xjunk" }]) {
      assert.equal((await call("flash", { ...args, allowMassErase: true })).isError, true);
    }
    assert.equal(check.mock.callCount(), 0);
    assert.equal((await call("flash", { filePath: firmware, allowMassErase: true })).isError, true);
    probe.setSerialNumber(undefined);
    probe.listDevices = async () => ({ rawOutput: "J-Link[0]: Connection: USB, Serial number: 12\nJ-Link[1]: Connection: USB, Serial number: 34" });
    assert.match((await call("unlock_target", { confirmMassErase: true })).content[0].text, /set_serial_number/);
    assert.equal(check.mock.callCount(), 1);
  });

  test("native recovery verifies on a fresh connection and stops if protection persists", async (t) => {
    const { call, probe } = subject("nRF52840_xxAA");
    const grants: boolean[] = [];
    t.mock.method(unlock, "nativeAccess", async (_config: unknown, _serial: string, allow: boolean) => {
      grants.push(allow);
      return allow ? "unlocked" : "locked";
    });
    probe.execRaw = () => assert.fail("must not program or retry");
    const result = await call("flash", { filePath: firmware, allowMassErase: true });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /may already be erased/);
    assert.deepEqual(grants, [false, true, false]);
  });

  test("explicit Commander runs without automatic attach and pins the only enumerated USB probe", async (t) => {
    const { call, probe } = subject("MKL25Z128xxx4");
    probe.setSerialNumber(undefined);
    probe.listDevices = async () => ({ rawOutput: "J-Link[0]: Connection: USB, Serial number: 456, ProductName: J-Link" });
    let checks = 0;
    t.mock.method(unlock, "nativeAccess", async () => ++checks === 1 ? "locked" : "accessible");
    probe.execRaw = async (cmd: string[], _speed: number, opts: object) => {
      assert.deepEqual(cmd, ["unlock Kinetis"]);
      assert.deepEqual(opts, { unlock: true, serial: "456" });
      return { success: true, rawOutput: "Unlocking device...\nO.K." };
    };
    assert.equal((await call("unlock_target", { confirmMassErase: true })).isError, undefined);
    assert.equal(checks, 2);
  });

  test("reports download failure without a second recovery or firmware attempt", async (t) => {
    const { call, probe } = subject("STM32F407VG");
    t.mock.method(unlock, "nativeAccess", async () => "accessible");
    const devpro = t.mock.method(unlock, "provisionerUnlock");
    let downloads = 0;
    probe.execRaw = async () => { downloads++; return { success: true, rawOutput: "Downloading file [bad.hex]...\nFailed to open file." }; };
    assert.equal((await call("flash", { filePath: firmware, allowMassErase: true })).isError, true);
    assert.equal(downloads, 1);
    assert.equal(devpro.mock.callCount(), 0);
  });

  test("explicit lock or permanent protection survives preflight without reset retries", async () => {
    const { probe } = subject("STM32F407VG");
    probe.recover = () => assert.fail("should not retry a protected device");
    for (const errorCode of [ProbeErrorCode.TARGET_LOCKED, ProbeErrorCode.RECOVERY_DISABLED]) {
      probe.execRaw = async () => ({ success: false, errorCode, rawOutput: "", output: "" });
      assert.equal((await probe.flash(firmware)).errorCode, errorCode);
    }
    assert.ok(unlock.detectedProtection.test("Secured GD32 device detected."));
    assert.ok(!unlock.detectedProtection.test("Unable to get access to the CPU or device is secured."));
    assert.ok(unlock.permanentProtection.test("ERROR: Device is permanently readprotected (RDP level 2)."));
  });
});
