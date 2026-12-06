import { test, describe, TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { JLinkBackend } from "../../src/probe/jlink";
import { ProbeErrorCode } from "../../src/probe/backend";
import { ProcessManager } from "../../src/utils/process-manager";

/**
 * J-Link Commander's `mem` parses its byte count as hex. A decimal count is
 * therefore silently misread, and the caller gets more bytes than it asked
 * for without any error:
 *
 *   mem 0x0, 20   -> 0x20 = 32 bytes
 *   mem 0x0, 256  -> 0x256 = 598 bytes
 *
 * Both observed on the nRF52840-DK. readFaultRegisters (20) and snapshot (64)
 * were both over-reading, and any caller counting the bytes back got a number
 * that did not match its request.
 *
 * The length must be BARE hex. `mem 0xe000edf0, 0x4` is rejected outright —
 * a first attempt at this fix used the 0x-prefixed form and took out the
 * DHCSR preflight, so every memory tool started reporting "Target may be
 * unreachable". Address takes 0x, length does not.
 *
 * Note what this suite can and cannot do: it pins the command string, not
 * J-Link's acceptance of it. Only the hardware tier can tell us which forms
 * the tool actually takes — this one codified the wrong guess and still
 * passed.
 */
describe("readMemory emits an explicit hex byte count", () => {
  function capture(): { cmds: string[][]; backend: JLinkBackend } {
    const backend = new JLinkBackend({ device: "NRF52840_XXAA" }, new ProcessManager());
    const cmds: string[][] = [];
    // Intercept at execRaw so we see the literal J-Link script, without
    // spawning anything.
    (backend as any).execRaw = async (c: string[]) => {
      cmds.push(c);
      return { success: true, rawOutput: "", output: "" };
    };
    return { cmds, backend };
  }

  const cases: [number, number, string][] = [
    [0x00000000, 20, "mem 0x0, 14"],
    [0x00000000, 256, "mem 0x0, 100"],
    [0xe000ed28, 20, "mem 0xe000ed28, 14"],
    [0x20000000, 64, "mem 0x20000000, 40"],
    [0x20000000, 4, "mem 0x20000000, 4"],
    [0x20000000, 4096, "mem 0x20000000, 1000"],
  ];

  for (const [addr, len, expected] of cases) {
    test(`${len} bytes at 0x${addr.toString(16)} -> ${expected}`, async () => {
      const { cmds, backend } = capture();
      await backend.readMemory(addr, len);
      assert.equal(cmds[cmds.length - 1][0], expected);
    });
  }

  test("a direct DHCSR read uses the same hex form", async () => {
    const { cmds, backend } = capture();
    await backend.readMemory(0xe000edf0, 4);
    assert.equal(cmds[cmds.length - 1][0], "mem 0xe000edf0, 4");
  });

  test("a decimal count would have over-read", () => {
    // Guards the reasoning, not the code: if someone reverts to a decimal
    // count, these are the byte counts the target would actually return.
    assert.equal(parseInt("20", 16), 32);
    assert.equal(parseInt("256", 16), 598);
    assert.equal(parseInt("64", 16), 100);
  });
});

describe("direct J-Link memory reads", () => {
  function fakeCommander(t: TestContext, output: string, exitCode: number) {
    const launches: { args: string[]; script: string }[] = [];
    t.mock.method(childProcess, "spawn", (_exe: string, args: string[]) => {
      const launch = { args, script: "" };
      launches.push(launch);
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      proc.stdin.on("data", (chunk) => { launch.script += chunk.toString(); });
      proc.stdin.on("end", () => {
        proc.stdout.end(output);
        proc.emit("close", exitCode);
      });
      return proc;
    });
    return launches;
  }

  test("two samples each attach once with initialization and reset retries disabled", async (t) => {
    const launches = fakeCommander(t, "J-Link>20000000 = 01 00 00 00  ....\n", 0);
    const probe = new JLinkBackend({ device: "NRF52840_XXAA", serialNumber: "12345", speed: 1000 }, new ProcessManager());

    for (let sample = 0; sample < 2; sample++) {
      const result = await probe.readMemory(0x20000000, 4);
      assert.equal(result.success, true);
      assert.equal(probe.parseMemoryDump(result.rawOutput)[0].hex, "01 00 00 00");
    }
    assert.equal(launches.length, 2);
    for (const { args, script } of launches) {
      assert.deepEqual(args, ["-NoGui", "1", "-device", "NRF52840_XXAA", "-if", "SWD", "-speed", "1000",
        "-AutoConnect", "0", "-SelectEmuBySN", "12345", "-ExitOnError", "1"]);
      assert.equal(script, "exec ForceAttachTarget=1\nexec InhibitConnectRetries=1\nconnect\nmem 0x20000000, 4\nexit\n");
    }
  });

  test("a failed attach returns an error without retrying or invoking reset recovery", async (t) => {
    const launches = fakeCommander(t, "Cannot connect to target.\n", 1);
    const probe = new JLinkBackend({ device: "NRF52840_XXAA" }, new ProcessManager());
    const result = await probe.readMemory(0x20000000, 4);
    assert.equal(result.success, false);
    assert.equal(result.errorCode, ProbeErrorCode.TARGET_UNREACHABLE);
    assert.equal(launches.length, 1);
  });

  test("MMIO attaches once without reset, halt or fallback recovery", async (t) => {
    const launches = fakeCommander(t, "J-Link>58024444 = 00000010\r\n", 0);
    const probe = new JLinkBackend({ device: "GD32H779ZWT7" }, new ProcessManager());
    const result = await probe.readMmio(0x58024444, 32);
    assert.deepEqual(result.values, ["0x00000010"]);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].script, "exec ForceAttachTarget=1\nexec InhibitConnectRetries=1\nconnect\nmem32 0x58024444, 1\nexit\n");
  });

  test("an explicit reset still sends the reset command", async (t) => {
    const launches = fakeCommander(t, "Resetting target\n", 0);
    const probe = new JLinkBackend({ device: "NRF52840_XXAA" }, new ProcessManager());
    assert.equal((await probe.reset()).success, true);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].script, "r\ngo\nexit\n");
  });
});
