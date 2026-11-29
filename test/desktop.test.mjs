import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { start } from '../server/main.mjs';
import { removeFixture } from './scratch.mjs';

test('desktop mode reads a scoped WAL snapshot, opens native links, and keeps source bytes intact', async (t) => {
  const fixture = resolve('.runtime', 'desktop-source-' + randomUUID());
  const cwd = resolve('.');
  await mkdir(fixture, { recursive: true });
  const stateFile = join(fixture, 'state_5.sqlite');
  const historyFile = join(fixture, 'thread_history_1.sqlite');
  const state = new DatabaseSync(stateFile);
  const history = new DatabaseSync(historyFile);
  t.after(() => { state.close(); history.close(); });
  state.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, name TEXT, title TEXT,
      first_user_message TEXT, updated_at INTEGER, updated_at_ms INTEGER, rollout_path TEXT);
    PRAGMA wal_checkpoint(TRUNCATE);`);
  history.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, status TEXT, started_at INTEGER,
      first_user_item_id TEXT, final_agent_item_id TEXT, rollout_ordinal INTEGER, rollout_end_byte_offset INTEGER);
    CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, item_id TEXT, item_type TEXT, item_json TEXT, rollout_ordinal INTEGER);
    PRAGMA wal_checkpoint(TRUNCATE);`);
  const id = randomUUID();
  const unrelated = randomUUID();
  const row = state.prepare("insert into threads values (?, ?, 0, ?, '', '', 1, null, null)");
  row.run(id, cwd, '已保存的桌面会话');
  row.run(unrelated, join(cwd, 'other'), '不可读取的范围');
  history.prepare("insert into thread_turns values (?, 'question-1', 'completed', 1, 'u1', 'a1', 1, 100)").run(id);
  const item = history.prepare("insert into thread_items values (?, 'question-1', ?, ?, ?, ?)");
  item.run(id, 'u1', 'userMessage', JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: '验证桌面历史' }] }), 1);
  item.run(id, 'comment', 'agentMessage', JSON.stringify({ type: 'agentMessage', phase: 'commentary', text: '进度消息' }), 2);
  for (let index = 0; index < 55; index++) {
    item.run(id, 'tool-' + index, 'commandExecution',
      JSON.stringify({ type: 'commandExecution', command: 'fixture-command-' + index }), index + 3);
  }
  item.run(id, 'compact', 'contextCompaction', JSON.stringify({ type: 'contextCompaction' }), 58);
  item.run(id, 'a1', 'agentMessage', JSON.stringify({ type: 'agentMessage', text: '从真实格式的 SQLite 快照读取' }), 59);
  const fingerprint = async () => Promise.all([stateFile, historyFile, stateFile + '-wal', historyFile + '-wal',
    stateFile + '-shm', historyFile + '-shm']
    .map(async (file) => createHash('sha256').update(await readFile(file)).digest('hex')));
  const before = await fingerprint();
  const dataDirectory = '.runtime/test-' + randomUUID();
  const app = await start({ port: 0, mode: 'desktop', desktopHome: fixture, dataDirectory });
  t.after(async () => { await app.close(); await removeFixture(dataDirectory); await removeFixture(fixture); });
  const workspace = await fetch(app.url + '/api/workspace').then((response) => response.json());
  assert.equal(workspace.threads.length, 1, JSON.stringify(workspace));
  assert.equal(workspace.threads[0].desktopUrl, 'codex://threads/' + id);
  assert.equal(workspace.threads[0].canFork, false);
  assert.equal(workspace.threads[0].turns[0].prompt, '验证桌面历史');
  assert.equal(workspace.threads[0].turns[0].tools, 55);
  const detail = await fetch(app.url + '/api/turn?thread=' + id + '&turn=question-1').then((response) => response.json());
  assert.equal(detail.prompt, '验证桌面历史');
  assert.equal(detail.answer, '从真实格式的 SQLite 快照读取');
  assert.equal(detail.tools.length, 50);
  assert.equal(detail.tools.at(-1).name, 'fixture-command-49');
  assert.equal(detail.compacted, true);
  assert.equal(detail.more, true);
  const reject = await fetch(app.url + '/api/fork', {
    method: 'POST', headers: { origin: app.url, 'content-type': 'application/json' },
    body: JSON.stringify({ threadId: id, turnId: 'question-1' })
  });
  assert.equal(reject.status, 409);
  assert.deepEqual(await fingerprint(), before);
});
