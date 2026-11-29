import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { launch } from '../scripts/launcher.mjs';
import { connectCodex, findCodex } from '../server/codex.mjs';
import { projectDirectory } from '../server/store.mjs';
import { removeFixture } from './scratch.mjs';

const run = promisify(execFile);
const root = resolve('.');
async function listen(handler = (_, response) => response.end('another local service')) {
  const server = createServer(handler);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  return { port, close: () => new Promise((done) => server.close(done)) };
}

test('launcher reuses its service and stops only the instance it started', async (t) => {
  const reserve = await listen();
  const options = { mode: 'demo', port: reserve.port };
  await reserve.close();
  const started = await launch('start', options);
  t.after(() => launch('stop', options));
  assert.equal(started.managed, true);
  assert.equal(started.running, true);
  assert.deepEqual(await launch('start', options), started);
  const denied = await fetch(started.url + '/api/launcher/stop', { method: 'POST', headers: { Origin: started.url } });
  assert.equal(denied.ok, false);
  assert.equal((await launch('status', options)).running, true);
  assert.equal((await launch('stop', options)).running, false);
  assert.equal((await launch('status', options)).running, false);
});

test('a different service on a requested port is left running', async (t) => {
  const other = await listen();
  t.after(() => other.close());
  const options = { mode: 'demo', port: other.port };
  assert.equal((await launch('status', options)).conflict, true);
  await assert.rejects(launch('start', options), /另一个工作区或服务/);
  await assert.rejects(launch('stop', options), /不由该项目启动器管理/);
  assert.equal(await fetch('http://127.0.0.1:' + other.port).then((response) => response.text()), 'another local service');
});

test('installed Codex finds the project skill and locally installable plugin', { timeout: 35000 }, async (t) => {
  const executable = await findCodex();
  if (spawnSync(executable, ['--version'], { windowsHide: true }).status !== 0) return t.skip('Codex CLI 未安装');
  await run(process.execPath, ['scripts/package-desktop-plugin.mjs'], { cwd: root, windowsHide: true });
  const fixture = '.runtime/test-' + randomUUID();
  const home = await projectDirectory(root, fixture + '/home');
  const temp = await projectDirectory(root, fixture + '/tmp');
  const engine = await connectCodex({ root, home, temp, executable, experimental: true });
  t.after(async () => { await engine.close(); await removeFixture(fixture); });
  const skills = await engine.request('skills/list', { cwds: [root], forceReload: true });
  assert.ok(skills.data.flatMap((entry) => entry.skills).some((skill) => skill.name === 'synapse-map'));
  const catalog = await engine.request('plugin/list', { cwds: [root], marketplaceKinds: ['local'] });
  assert.ok(catalog.marketplaces.find((market) => market.name === 'synapse-local')?.plugins.some((item) => item.name === 'codex-synapse-desktop'));
  const params = { marketplacePath: resolve('.agents/plugins/marketplace.json'), pluginName: 'codex-synapse-desktop' };
  const preview = await engine.request('plugin/read', params);
  const metadata = preview.plugin.summary.interface;
  assert.match(metadata.shortDescription, /会话地图/);
  assert.match(metadata.longDescription, /整理工作\n[\s\S]+开始使用\n[\s\S]+使用须知\n[\s\S]+原生会话/);
  assert.equal(preview.plugin.description, metadata.longDescription);
  assert.deepEqual(metadata.defaultPrompt, [
    '打开这个项目的会话地图',
    '在 Windows 应用中打开 Synapse 演示地图',
    '检查 Synapse Windows 应用是否已启动'
  ]);
  await engine.request('plugin/install', params);
  const installed = await engine.request('plugin/read', params);
  assert.equal(installed.plugin.summary.enabled, true);
  assert.equal(installed.plugin.summary.interface.longDescription, metadata.longDescription);
  assert.deepEqual(installed.plugin.summary.interface.defaultPrompt, metadata.defaultPrompt);
  assert.ok(installed.plugin.mcpServers.length, JSON.stringify(installed.plugin));
  await engine.request('config/mcpServer/reload');
  const { thread } = await engine.request('thread/start', { cwd: root, sandbox: 'read-only', approvalPolicy: 'never' });
  const { data } = await engine.request('mcpServerStatus/list', { threadId: thread.id });
  const mcp = data.find((server) => server.name.includes('synapse-desktop'));
  assert.ok(mcp?.tools.synapse_open, JSON.stringify(data));
  if (process.platform === 'win32') {
    assert.equal(mcp.tools.synapse_open.inputSchema.properties.presentation.default, 'window');
    const window = await engine.request('mcpServer/tool/call', {
      threadId: thread.id, server: mcp.name, tool: 'synapse_status', arguments: {}
    });
    assert.equal(window.structuredContent?.presentation, 'window', JSON.stringify(window));
  }
  const response = await engine.request('mcpServer/tool/call', {
    threadId: thread.id, server: mcp.name, tool: 'synapse_status', arguments: { mode: 'demo', presentation: 'browser' }
  });
  assert.equal(response.structuredContent?.url, 'http://127.0.0.1:4318', JSON.stringify(response));
  if (!(await launch('status', { mode: 'demo' })).conflict) {
    if (!response.structuredContent.running) t.after(() => launch('stop', { mode: 'demo' }));
    const opened = await engine.request('mcpServer/tool/call', {
      threadId: thread.id, server: mcp.name, tool: 'synapse_open', arguments: { mode: 'demo', presentation: 'browser', openBrowser: false }
    });
    assert.equal(opened.structuredContent?.running, true, JSON.stringify(opened));
    assert.match(await fetch(opened.structuredContent.url).then((result) => result.text()), /Codex Synapse/);
  }
});
