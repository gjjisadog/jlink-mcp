import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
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
const transport = new StdioClientTransport({ command, args: [server], cwd: directory, env, stderr: 'pipe' });
const client = new Client({ name: 'windows-offline-install-check', version: '1.0.0' });
try {
  await client.connect(transport);
  const sourcePackage = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(client.getServerVersion().name, sourcePackage.name);
  assert.equal(client.getServerVersion().version, sourcePackage.version);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 48);
  const result = await client.callTool({ name: 'get_config', arguments: {} });
  assert.notEqual(result.isError, true);
  const state = JSON.parse(result.content.find(c => c.type === 'text').text);
  assert.equal(state.deviceConfigured, false);
  console.log(JSON.stringify({ server: client.getServerVersion(), toolCount: tools.length, device: state.device }));
} finally {
  await client.close();
}
