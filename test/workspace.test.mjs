import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { start } from '../server/main.mjs';
import { codexEnvironment, findCodex, normalizeTurn } from '../server/codex.mjs';
import { buildGraph, nodeKey } from '../public/graph.mjs';
import { removeFixture } from './scratch.mjs';

function client(app) {
  return async (path, body, method = 'POST') => {
    const response = await fetch(app.url + '/api' + path, body === undefined ? {} : {
      method, headers: { 'content-type': 'application/json', origin: app.url }, body: JSON.stringify(body)
    });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
}

test('native-style lineage, context and handoff survive reload', async (t) => {
  const dataDirectory = '.runtime/test-' + randomUUID();
  let app = await start({ port: 0, dataDirectory });
  t.after(async () => { await app?.close(); await removeFixture(dataDirectory); });
  let api = client(app);
  const initial = await api('/workspace');
  assert.deepEqual(initial.stats, { threads: 3, branches: 2, turns: 7 });
  const branch = await api('/fork', { threadId: 'demo-main', turnId: 's2' });
  const newTurn = await api('/send', { threadId: branch.id, prompt: '测试分支重点' });
  const detail = await api('/turn?thread=' + branch.id + '&turn=' + newTurn.turnId);
  assert.equal(detail.prompt, '测试分支重点');
  const focus = await api('/focus', {
    threadId: branch.id, enabled: true, preset: 'debug', notes: 'Windows 响应延迟复现条件'
  }, 'PATCH');
  assert.equal(focus.preset, 'debug');
  await api('/decisions', { text: '只在项目内写入', source: { threadId: 'demo-main', turnId: 's2' } });
  const brief = await api('/brief', { threadIds: [branch.id, 'demo-perf'], question: '比较实现进展' });
  assert.match(brief.text, /Windows 响应延迟复现条件/);
  assert.match(brief.text, /故障排查/);
  assert.match(brief.text, /只在项目内写入/);
  assert.equal(brief.sources.length, 2);
  const handoff = await api('/create', { name: '交接会话', prompt: brief.text });
  const organized = await api('/manager', { task: 'organize', threadIds: [branch.id, 'demo-perf'], prompt: '按分支整理' });
  assert.match(organized.entries[0].reply, /会话地图设计/);
  assert.ok(organized.entries[0].sources.some((entry) => entry.threadId === branch.id));
  const groups = await api('/groups', { ...organized.entries[0].groups[0], name: '核心实现' });
  assert.equal(groups[0].name, '核心实现');
  const stats = await api('/manager', { task: 'stats', threadIds: [], prompt: '查看统计' });
  assert.match(stats.entries.at(-1).reply, /会话分支 3/);
  const graphData = await api('/workspace');
  const graph = buildGraph(graphData.threads, graphData.layout);
  assert.ok(graph.edges.some((edge) => edge.from === 'demo-main:s2' && edge.to === nodeKey(branch.id, newTurn.turnId) && edge.kind === 'branch'));
  assert.equal(graphData.threads.find((thread) => thread.id === branch.id).turns.length, 1);
  await api('/layout', { key: 'demo-main:s2', x: 100, y: 25 }, 'PATCH');
  await api('/archive', { threadId: handoff.id, archived: true });
  await app.close();
  app = await start({ port: 0, dataDirectory });
  api = client(app);
  const reloaded = await api('/workspace');
  assert.deepEqual(reloaded.layout['demo-main:s2'], { x: 100, y: 25 });
  assert.equal(reloaded.threads.find((thread) => thread.id === handoff.id).archived, true);
  assert.deepEqual(reloaded.threads.find((thread) => thread.id === branch.id).focus, focus);
  assert.equal(reloaded.decisions[0].source.turnId, 's2');
  assert.equal((await api('/manager')).entries.length, 2);
  assert.equal(reloaded.groups[0].id, groups[0].id);
  assert.deepEqual(await api('/groups/remove', { id: groups[0].id }, 'PATCH'), []);
  const forged = await fetch(app.url + '/api/fork', {
    method: 'POST', headers: { origin: 'http://somewhere.invalid', 'content-type': 'application/json' }, body: '{}'
  });
  assert.equal(forged.status, 403);
});

test('native item projection retains answers, bounded tools and compaction markers', () => {
  const turn = {
    id: 'abc', status: 'completed', startedAt: 1,
    items: [
      { type: 'userMessage', content: [{ type: 'text', text: '问题' }, { type: 'localImage' }] },
      { type: 'agentMessage', phase: 'commentary', text: '处理中' },
      { type: 'agentMessage', phase: 'final_answer', text: '完整回复' },
      { type: 'commandExecution', command: 'test', aggregatedOutput: 'x'.repeat(50000) },
      { type: 'contextCompaction' }
    ]
  };
  const detail = normalizeTurn(turn);
  assert.equal(detail.prompt, '问题\n[附件]');
  assert.equal(detail.answer, '完整回复');
  assert.equal(detail.tools[0].detail.length, 24000);
  assert.equal(detail.compacted, true);
  assert.equal(normalizeTurn(turn, true).tools[0].detail, '');
  assert.equal(codexEnvironment('test-home', 'test-temp').CODEX_HOME, 'test-home');
  assert.equal(codexEnvironment('test-home', 'test-temp').OPENAI_API_KEY, undefined);
});

test('installed App Server lists project-local sessions with model sending disabled', async (t) => {
  if (spawnSync(await findCodex(), ['--version'], { windowsHide: true }).status !== 0) return t.skip('Codex CLI 未安装');
  const dataDirectory = '.runtime/test-' + randomUUID();
  const app = await start({ port: 0, mode: 'isolated', dataDirectory, runtimeDirectory: dataDirectory });
  t.after(async () => { await app.close(); await removeFixture(dataDirectory); });
  const api = client(app);
  const initial = await api('/workspace');
  assert.equal(initial.mode, 'isolated');
  assert.equal(initial.capabilities.send, false);
  const denied = await fetch(app.url + '/api/send', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: app.url },
    body: JSON.stringify({ threadId: 'any', prompt: 'this must not reach a model' })
  });
  assert.equal(denied.status, 409);
  assert.match((await denied.json()).error, /尚未启用模型/);
});
