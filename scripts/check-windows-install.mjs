import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const directory = path.resolve(process.argv[2]);
const command = path.join(directory, 'runtime', 'node.exe');
const server = path.join(directory, 'app', 'standalone.js');
const config = readFileSync(path.join(directory, 'codex-mcp.toml'), 'utf8');
assert.ok(config.includes(JSON.stringify(command.replaceAll('\\', '/'))));
assert.ok(config.includes(JSON.stringify(server.replaceAll('\\', '/'))));
const env = { ...process.env, PROBE_TYPE: 'jlink' };
delete env.JLINK_DEVICE;
delete env.SVD_PATH;
const transport = new StdioClientTransport({ command, args: [server], cwd: directory, env, stderr: 'pipe' });
const client = new Client({ name: 'windows-offline-install-check', version: '1.0.0' });
try {
  await client.connect(transport);
  const sourcePackage = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(client.getServerVersion().name, sourcePackage.name);
  assert.equal(client.getServerVersion().version, sourcePackage.version);
  const { tools } = await client.listTools();
  for (const name of ['describe_register', 'read_variable', 'set_breakpoint', 'get_config']) {
    assert.ok(tools.some(tool => tool.name === name), `Missing tool: ${name}`);
  }
  assert.ok(tools.find(tool => tool.name === 'set_breakpoint').inputSchema.properties.symbol);
  const result = await client.callTool({ name: 'get_config', arguments: {} });
  assert.notEqual(result.isError, true);
  const state = JSON.parse(result.content.find(c => c.type === 'text').text);
  assert.equal(state.deviceConfigured, false);
  assert.equal(state.gdb.targetState, 'unknown');
  assert.equal(state.svdPath, null);
  const svdPath = fileURLToPath(new URL('../test/fixtures/nrf52840.svd.gz', import.meta.url));
  await client.callTool({ name: 'set_svd_path', arguments: { path: svdPath } });
  const described = await client.callTool({ name: 'describe_register', arguments: { peripheral: 'UARTE0', register: 'ENABLE' } });
  const register = JSON.parse(described.content.find(c => c.type === 'text').text);
  assert.equal(register.address, '0x40002500');
  assert.equal(register.resetValue, '0x00000000');
  const invalid = await client.callTool({ name: 'set_breakpoint', arguments: { symbol: 'main', address: '0x44' } });
  assert.equal(invalid.isError, true);
  await client.callTool({ name: 'set_device', arguments: { device: 'GD32H779ZWT7' } });
  const noSession = await client.callTool({ name: 'read_variable', arguments: { name: 'motor_speed' } });
  assert.equal(noSession.isError, true);
  console.log(JSON.stringify({ server: client.getServerVersion(), toolCount: tools.length, device: state.device }));
} finally {
  await client.close();
}
