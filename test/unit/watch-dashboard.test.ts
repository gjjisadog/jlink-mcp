import { test } from "node:test";
import assert from "node:assert/strict";
import { GDBClient } from "../../src/gdb/gdb-client";
import { SvdRegistry } from "../../src/svd";
import { WatchDashboard } from "../../src/watch/dashboard";
import { StubBackend } from "../helpers";

test("the local watch URL is shared within a session and only accepts bounded read requests", async () => {
  const dashboard = new WatchDashboard(new GDBClient(), new StubBackend(), () => new SvdRegistry());
  try {
    const [first, second] = await Promise.all([dashboard.open(), dashboard.open()]);
    assert.equal(first, second);
    const url = new URL(first);
    assert.equal(url.hostname, "127.0.0.1");
    const shell = await (await fetch(url.origin)).text();
    assert.match(shell, /CPU 寄存器/);
    assert.ok(!shell.includes(url.hash.slice(1)));
    const headers = { authorization: "Bearer " + url.hash.slice(1) };
    const sample = url.origin + "/sample";
    assert.equal((await fetch(sample)).status, 403);
    assert.equal((await fetch(sample, { headers: { ...headers, origin: "http://example.invalid" } })).status, 403);
    for (const query of ["var=foo()", "var=x%0A", "svd=abc", "cmd=resume", "var=x&".repeat(17)]) {
      assert.equal((await fetch(sample + "?" + query, { headers })).status, 400, query);
    }
    const response = await fetch(sample + "?var=speed", { headers });
    const body = await response.json() as Awaited<ReturnType<typeof dashboard.sample>>;
    assert.equal(body.gdb.targetState, "unknown");
    assert.equal(body.registers, null);
    assert.match(body.values[0].error ?? "", /GDB/);
  } finally { dashboard.close(); }
});

test("live RAM samples change while CPU registers retain their halted timestamp", async () => {
  const owner = new GDBClient();
  const reader = new GDBClient();
  let running = false, regReads = 0, value = 20;
  owner.getStatus = () => ({ connected: true, targetState: running ? "running" : "halted", elfFile: "app.elf" });
  owner.prepareWatch = async () => reader;
  owner.readStoppedRegisters = async () => {
    assert.ok(!running); regReads++;
    return { success: true, output: "pc  0x2000  main" };
  };
  const commands: string[] = [];
  reader.command = async cmd => {
    commands.push(cmd);
    return { success: true, output: cmd.startsWith("x/") ? "0x40000002: 0x0008" : String(++value) };
  };
  const svd = new SvdRegistry();
  svd.findRegister = (_peripheral, name) => ({
    name, address: 0x40000002, size: 16, access: name === "WO" ? "write-only" : "read-write",
    hasReadAction: name === "CLEAR", fields: [],
  });
  const dashboard = new WatchDashboard(owner, new StubBackend(), () => svd);
  const stopped = await dashboard.sample([]);
  running = true;
  const first = await dashboard.sample([{ kind: "var", name: "speed" }, { kind: "svd", name: "P.STATUS" },
    { kind: "svd", name: "P.CLEAR" }, { kind: "svd", name: "P.WO" }]);
  const next = await dashboard.sample([{ kind: "var", name: "speed" }]);
  assert.deepEqual(commands, ['-data-evaluate-expression "::speed"', "x/1xh 0x40000002", '-data-evaluate-expression "::speed"']);
  assert.deepEqual(first.values.map(e => e.value), ["21", "0x0008", undefined, undefined]);
  assert.match(first.values[2].error!, /副作用/);
  assert.equal(next.values[0].value, "22");
  assert.equal(next.registers?.PC, "0x00002000");
  assert.equal(next.registerTime, stopped.registerTime);
  assert.equal(regReads, 1);
  owner.disconnect();
  assert.equal((await dashboard.sample([])).registers, null);
});

test("observation leaves a pending breakpoint for gdb_wait and never attaches mid-run", async () => {
  const client = new GDBClient();
  const internal = client as any;
  internal.connected = true;
  internal.proc = { stdin: { write: (line: string) => {
    const token = line.match(/^\d+/)![0];
    internal.handleOutput('~"r0  0x0\\npc  0x1234\\n"\n' + token + "^done\n");
  } } };
  internal.handleOutput("*run");
  internal.handleOutput('ning,thread-id="all"\n');
  await assert.rejects(client.prepareWatch(), /下次停机/);
  assert.equal((await client.readStoppedRegisters()).success, false);
  internal.handleOutput('*stopped,rea');
  internal.handleOutput('son="breakpoint-hit",bkptno="1"\n');
  assert.match((await client.readStoppedRegisters()).output, /^pc  0x1234$/m);
  assert.match((await client.wait(100)).stopReason!, /breakpoint-hit/);
});
