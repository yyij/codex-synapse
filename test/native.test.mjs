import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { start } from '../server/main.mjs';
import { connectCodex, findCodex } from '../server/codex.mjs';
import { createDesktopWriter } from '../server/desktop-writer.mjs';
import { removeFixture } from './scratch.mjs';

function fixtureModel() {
  const received = [];
  const visits = [];
  let holdNext = false;
  const server = createServer(async (request, response) => {
    visits.push(request.method + ' ' + request.url);
    if (request.method !== 'POST' || !request.url.startsWith('/v1/responses')) {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const part of request) chunks.push(part);
    const prompt = JSON.parse(Buffer.concat(chunks).toString());
    received.push(prompt);
    const number = received.length;
    if (holdNext) {
      holdNext = false;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.flushHeaders();
      return;
    }
    const message = {
      id: 'msg_fixture_' + number, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '本地模型夹具回复 ' + number, annotations: [] }]
    };
    const id = 'resp_fixture_' + number;
    const result = {
      id, object: 'response', created_at: 1, status: 'completed', model: prompt.model, output: [message],
      usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 210 }
    };
    const events = [
      { type: 'response.created', response: { ...result, status: 'in_progress', output: [], usage: null } },
      { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: message.content[0].text },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response: result }
    ];
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of events) response.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    response.end();
  });
  server.on('upgrade', (request, socket) => {
    visits.push('UPGRADE ' + request.url);
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  return { server, received, visits, holdNext() { holdNext = true; } };
}

test('desktop map and Codex App Servers see the same durable project and conversations', { timeout: 35000 }, async (t) => {
  const executable = await findCodex();
  if (spawnSync(executable, ['--version'], { windowsHide: true }).status !== 0) return t.skip('Codex CLI 未安装');
  const mock = fixtureModel();
  await new Promise((listen) => mock.server.listen(0, '127.0.0.1', listen));
  const fixture = '.runtime/native-' + randomUUID();
  const root = resolve(fixture);
  const home = join(root, 'home');
  const cwd = join(root, '同步验收');
  await mkdir(home, { recursive: true });
  await mkdir(cwd);
  await writeFile(join(home, 'config.toml'), [
    'model_provider = "synapse_fixture"', 'model = "gpt-5-mini"',
    '[model_providers.synapse_fixture]', 'name = "Synapse offline fixture"',
    'base_url = "http://127.0.0.1:' + mock.server.address().port + '/v1"',
    'wire_api = "responses"', 'supports_websockets = false', 'requires_openai_auth = false'
  ].join('\n'));
  const writer = await createDesktopWriter(root, { home, executable });
  const terminals = new Set();
  let peer;
  let app;
  t.after(async () => {
    await peer?.close();
    await app?.close();
    await writer.close();
    mock.server.closeAllConnections();
    await new Promise((done) => mock.server.close(done));
    await removeFixture(fixture);
  });
  const connect = () => connectCodex({
    root, home, temp: root, executable, experimental: true,
    onEvent(method, value) { if (method === 'turn/completed') terminals.add(value.turn.id); }
  });
  peer = await connect();
  app = await start({
    port: 0, rootDirectory: root, mode: 'desktop', desktopHome: home,
    workspaceDirectory: cwd, nativeDesktop: true, nativeWriter: writer
  });
  const api = async (path, body, method = 'POST') => {
    const response = await fetch(app.url + '/api/' + path, body ? {
      method, headers: { origin: app.url, 'content-type': 'application/json' }, body: JSON.stringify(body)
    } : {});
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  };
  const until = async (read, description) => {
    for (let i = 0; i < 80; i++) {
      const result = await read();
      if (result) return result;
      await delay(125);
    }
    assert.fail(description);
  };
  const created = await api('create', { name: '从地图创建的原生会话', prompt: '第一轮来自地图' });
  const saved = await until(async () => {
    const map = await api('workspace');
    return map.threads.find((item) => item.id === created.id)?.turns[0]?.status === 'completed' && map;
  }, '地图创建的首轮应进入原生记录');
  const catalogItem = saved.desktopProjects.find((entry) => entry.threads.some((chat) => chat.id === created.id));
  assert.ok(catalogItem?.id, JSON.stringify(saved.desktopProjects));
  assert.equal((await peer.request('project/list', {})).data.find((item) => item.id === catalogItem.id)?.name, '同步验收');
  const listed = await peer.request('thread/list', { cwd, modelProviders: [] });
  assert.ok(listed.data.some((item) => item.id === created.id));
  const native = await until(async () => {
    try { return await peer.request('thread/resume', { threadId: created.id, sandbox: 'read-only', approvalPolicy: 'never', excludeTurns: true }); }
    catch (error) { if (!/active writer/i.test(error.message)) throw error; return false; }
  }, '地图保存后另一 Codex 客户端应能接续');
  assert.equal(native.thread.id, created.id);
  const { turn } = await peer.request('turn/start', {
    threadId: created.id, input: [{ type: 'text', text: '第二轮来自 Codex', text_elements: [] }]
  });
  await until(() => terminals.has(turn.id), 'Codex 继续同一文件中的会话');
  const updated = await until(async () => {
    const map = await api('workspace');
    return map.threads.find((item) => item.id === created.id && item.turns.some((entry) => entry.id === turn.id));
  }, '地图应读取 Codex 的新轮次');
  assert.equal(updated.turns.at(-1).prompt, '第二轮来自 Codex');
  const busy = await fetch(app.url + '/api/send', {
    method: 'POST', headers: { origin: app.url, 'content-type': 'application/json' },
    body: JSON.stringify({ threadId: created.id, prompt: '占用期间的并发发送' })
  });
  assert.equal(busy.status, 409);
  assert.match((await busy.json()).error, /正在由 Codex 使用/);
  await peer.close();
  const incoming = await api('send', { threadId: created.id, prompt: '第三轮来自地图' });
  await until(async () => (await api('workspace')).threads
    .find((item) => item.id === created.id)?.turns.some((entry) => entry.id === incoming.turnId && entry.status === 'completed'),
  '地图应追加到原生会话');
  const forked = await api('fork', { threadId: created.id, turnId: created.turnId });
  const branch = await until(async () => (await api('workspace')).threads
    .find((item) => item.id === forked.id), '原生分支应出现在项目里');
  assert.equal(branch.anchor.turnId, created.turnId);
  assert.equal(branch.inheritedCount, 1);
  peer = await connect();
  const matches = (await peer.request('thread/list', { cwd, modelProviders: [] })).data;
  assert.ok(matches.some((item) => item.id === forked.id));
  assert.ok((await peer.request('thread/turns/list', { threadId: created.id, itemsView: 'summary' })).data
    .some((item) => item.id === incoming.turnId));
  assert.equal(mock.received.length, 3);

  const configuration = await api('turn?' + new URLSearchParams({ thread: created.id, turn: created.turnId }));
  assert.equal(configuration.model, 'gpt-5-mini');
  assert.ok(Array.isArray((await api('models')).models));
  const secondProject = await api('project/create', { name: '地图创建的空项目', directory: root });
  assert.ok((await peer.request('project/list', {})).data.some((item) => item.id === secondProject.id));
  await api('settings', { syncMode: 'browse', map: { cardDragMode: 'card' } }, 'PATCH');
  const browsing = await api('workspace');
  assert.equal(browsing.mapSettings.cardDragMode, 'card');
  assert.equal(browsing.capabilities.create, false);
  assert.equal(browsing.threads.every((thread) => !thread.canDelete), true);
  const denied = await fetch(app.url + '/api/delete', {
    method: 'POST', headers: { origin: app.url, 'content-type': 'application/json' },
    body: JSON.stringify({ threadId: forked.id })
  });
  assert.equal(denied.status, 400);
  await api('settings', { syncMode: 'sync' }, 'PATCH');

  mock.holdNext();
  const live = await api('create', { name: '暂停与补充验收', prompt: '等待停止', model: 'gpt-5-mini', effort: 'high' });
  await until(async () => (await api('workspace')).threads.some((thread) => thread.id === live.id && thread.canControl && thread.activeTurnId === live.turnId), '运行轮次应可控制');
  await until(() => mock.received.at(-1)?.reasoning?.effort === 'high', '模型请求应使用选择的思考强度');
  await api('steer', { threadId: live.id, turnId: live.turnId, prompt: '补充给当前原生轮次' });
  await api('interrupt', { threadId: live.id, turnId: live.turnId });
  await until(async () => !writer.active(live.id) && (await api('workspace')).threads.find((thread) => thread.id === live.id)?.turns.at(-1)?.status === 'interrupted', '停止应写入原生历史');
  await api('delete', { threadId: live.id });
  await until(async () => !(await api('workspace')).threads.some((item) => item.id === live.id), '地图应移除已删除会话');
  assert.equal((await peer.request('thread/list', { cwd, modelProviders: [] })).data.some((item) => item.id === live.id), false);
});

test('real App Server creates and forks completed turns against a local model fixture', { timeout: 45000 }, async (t) => {
  if (spawnSync(await findCodex(), ['--version'], { windowsHide: true }).status !== 0) return t.skip('Codex CLI 未安装');
  const mock = fixtureModel();
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  t.after(() => { mock.server.closeAllConnections(); return new Promise((done) => mock.server.close(done)); });
  const runtimeDirectory = '.runtime/native-' + randomUUID();
  const home = resolve(runtimeDirectory, 'codex-home');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'config.toml'), [
    'model_provider = "synapse_fixture"',
    'model = "gpt-5-mini"',
    'cli_auth_credentials_store = "file"',
    '[model_providers.synapse_fixture]',
    'name = "Synapse offline fixture"',
    'base_url = "http://127.0.0.1:' + mock.server.address().port + '/v1"',
    'wire_api = "responses"',
    'supports_websockets = false',
    'requires_openai_auth = false',
    ''
  ].join('\n'), { flag: 'wx' });
  let debug = '';
  const app = await start({
    port: 0, mode: 'isolated', model: 'gpt-5-mini', dataDirectory: runtimeDirectory, runtimeDirectory,
    onDiagnostic: (line) => { debug = (debug + line).slice(-6000); }
  });
  t.after(async () => { await app.close(); await removeFixture(runtimeDirectory); });
  async function api(path, body, source = app) {
    const response = await fetch(source.url + '/api' + path, body ? {
      method: 'POST', headers: { origin: source.url, 'content-type': 'application/json' }, body: JSON.stringify(body)
    } : {});
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  }
  async function completed(threadId, count) {
    let last;
    for (let attempt = 0; attempt < 160; attempt++) {
      last = (await api('/workspace')).threads.find((thread) => thread.id === threadId);
      if (last?.turns?.length === count && last.status !== 'active' &&
          last.turns.every((turn) => turn.status === 'completed')) return last;
      await delay(120);
    }
    throw new Error('目标轮次未完成；本地模型请求 ' + mock.received.length + '；本地访问 ' +
      mock.visits.join(', ') + '；最后状态 ' + JSON.stringify(last) + '\nApp Server: ' + debug);
  }
  const base = await api('/create', { name: '原生接入验证' });
  const first = await api('/send', { threadId: base.id, prompt: '第一轮：公开接口保持兼容' });
  const one = await completed(base.id, 1);
  assert.match(one.turns[0].prompt, /保持兼容/);
  await api('/send', { threadId: base.id, prompt: '第二轮：不同路线中的决定' });
  await completed(base.id, 2);
  const child = await api('/fork', { threadId: base.id, turnId: first.turnId });
  const forked = (await api('/workspace')).threads.find((thread) => thread.id === child.id);
  assert.equal(forked.inheritedCount, 1, JSON.stringify(forked));
  assert.equal(forked.totalTurns, 1);
  assert.deepEqual(forked.turns, []);
  const third = await api('/send', { threadId: child.id, prompt: '在选定历史点继续' });
  const branch = await completed(child.id, 1);
  assert.equal(branch.totalTurns, 2);
  const body = await api('/turn?thread=' + child.id + '&turn=' + third.turnId);
  assert.match(body.answer, /本地模型夹具回复/);
  assert.equal(mock.received.length, 3);
  const branchRequest = JSON.stringify(mock.received[2].input);
  assert.match(branchRequest, /公开接口保持兼容/);
  assert.doesNotMatch(branchRequest, /不同路线中的决定/);

  const nextRuntime = '.runtime/import-' + randomUUID();
  const nextHome = resolve(nextRuntime, 'codex-home');
  await mkdir(nextHome, { recursive: true });
  await writeFile(join(nextHome, 'config.toml'), await readFile(join(home, 'config.toml')));
  const observer = await start({
    port: 0, mode: 'desktop', desktopHome: home, model: 'gpt-5-mini',
    dataDirectory: nextRuntime, runtimeDirectory: nextRuntime
  });
  t.after(async () => { await observer.close(); await removeFixture(nextRuntime); });
  const desk = await api('/workspace', undefined, observer);
  assert.equal(desk.threads.find((entry) => entry.id === base.id).canFork, true);
  const imported = await api('/fork', { threadId: base.id, turnId: first.turnId }, observer);
  const importedView = (await api('/workspace', undefined, observer)).threads.find((thread) => thread.id === imported.id);
  assert.equal(importedView.totalTurns, 1);
  assert.equal(importedView.inheritedCount, 1);
  assert.equal(importedView.source, 'isolated');
  assert.equal(importedView.desktopUrl, undefined);
  assert.equal(mock.received.length, 3);
  const newMessage = await api('/send', { threadId: imported.id, prompt: '从桌面历史的隔离副本继续' }, observer);
  for (let attempt = 0; attempt < 60 && mock.received.length < 4; attempt++) await delay(100);
  assert.match(JSON.stringify(mock.received[3]?.input), /公开接口保持兼容/);
  assert.doesNotMatch(JSON.stringify(mock.received[3]?.input), /不同路线中的决定/);
  assert.ok(newMessage.turnId);
  assert.ok(!(await api('/workspace')).threads.some((thread) => thread.id === imported.id));

  const descendant = await api('/fork', { threadId: child.id, turnId: third.turnId }, observer);
  const observed = await api('/workspace', undefined, observer);
  const originalChild = observed.threads.find((thread) => thread.id === child.id);
  assert.deepEqual(originalChild.anchor.threadId, base.id);
  assert.equal(originalChild.inheritedCount, 1);
  assert.equal(originalChild.turns[0].number, 2);
  const nestedCopy = observed.threads.find((thread) => thread.id === descendant.id);
  assert.equal(nestedCopy.inheritedCount, 2);
  const copiedFiles = await readdir(join(nextHome, 'sessions'), { recursive: true });
  const copiedSource = copiedFiles.find((path) => path.endsWith('-' + base.id + '.jsonl'));
  assert.ok(copiedSource);
  const saved = await readFile(join(nextHome, 'sessions', copiedSource), 'utf8');
  assert.match(saved, /公开接口保持兼容/);
  assert.doesNotMatch(saved, /不同路线中的决定/);

  const firstManager = await api('/manager', { task: 'summary', prompt: '总结两条分支', threadIds: [base.id, child.id] }, observer);
  assert.equal(firstManager.entries.at(-1).model, true);
  assert.equal(firstManager.entries.at(-1).sources.length, 2);
  let manager;
  for (let attempt = 0; attempt < 60; attempt++) {
    manager = await api('/manager', undefined, observer);
    if (manager.entries.at(-1).status !== 'inProgress') break;
    await delay(100);
  }
  assert.equal(manager.entries.at(-1).status, 'completed', JSON.stringify(manager));
  assert.match(manager.entries.at(-1).reply, /本地模型夹具回复/);
  const request = mock.received.find((body) => JSON.stringify(body.input).includes('总结两条分支'));
  assert.ok(request);
  assert.match(JSON.stringify(request.input), /不同路线中的决定/);
  assert.ok(!(await api('/workspace', undefined, observer)).threads.some((thread) => thread.name === 'Synapse · 统筹对话'));
});
