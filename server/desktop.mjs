import { DatabaseSync } from 'node:sqlite';
import { copyFile, mkdtemp, open, realpath, rmdir, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { projectDirectory } from './store.mjs';
import { normalizeTurn } from './codex.mjs';
import { preview } from './projection.mjs';

const desktopId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const systemItems = new Set(['contextCompaction', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch']);
const fingerprint = async (file) => {
  try {
    const value = await stat(file, { bigint: true });
    return [value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

async function withDesktopSnapshot(input, scratch, project) {
  const directory = await mkdtemp(join(scratch, 'read-'));
  const database = join(directory, 'snapshot.sqlite');
  const wal = database + '-wal';
  let db;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = await Promise.all([fingerprint(input), fingerprint(input + '-wal')]);
      if (!before[0]) throw new Error('桌面会话数据库找不到：' + input);
      try {
        await copyFile(input, database);
        if (before[1]) await copyFile(input + '-wal', wal);
        else await unlink(wal).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      } catch (error) {
        if (error.code !== 'ENOENT' || attempt === 3) throw error;
        await delay(25);
        continue;
      }
      const after = await Promise.all([fingerprint(input), fingerprint(input + '-wal')]);
      if (before[0] === after[0] && before[1] === after[1]) {
        db = new DatabaseSync(database);
        db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF');
        return project(db);
      }
      await delay(25);
    }
    throw new Error('桌面正在写入会话记录，请稍后刷新');
  } finally {
    db?.close();
    for (const name of ['', '-wal', '-shm', '-journal']) {
      await unlink(database + name).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(directory);
  }
}

async function forkParent(home, path) {
  if (!path || !isAbsolute(path)) return null;
  let handle;
  try {
    const verified = await realpath(path);
    const within = relative(home, verified);
    if (!within || isAbsolute(within) || within.startsWith('..' + sep) || !verified.endsWith('.jsonl')) return null;
    handle = await open(verified, 'r');
    const buffer = Buffer.alloc(128 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const content = buffer.subarray(0, bytesRead).toString('utf8');
    for (const line of content.split(/\r?\n/).slice(0, 4)) {
      if (!line) continue;
      const entry = JSON.parse(line);
      if (entry.type !== 'session_meta') continue;
      const parent = entry.payload?.forked_from_id ?? entry.payload?.forkedFromId;
      return desktopId.test(parent ?? '') ? parent : null;
    }
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
  return null;
}

function jsonItems(rows) {
  return rows.flatMap((row) => {
    try {
      const item = JSON.parse(row.item_json);
      return item?.type ? [item] : [];
    } catch {
      return [];
    }
  });
}

function historySchema(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'thread_turns'").get() ||
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'thread_items'").get()) {
    throw new Error('桌面会话数据库的结构与此版本不兼容');
  }
}

export async function desktopProvider(root, { desktopHome = join(homedir(), '.codex'), workspaceDirectory = root } = {}) {
  const home = await realpath(desktopHome);
  const workspace = await realpath(workspaceDirectory);
  const scratch = await projectDirectory(root, '.runtime/desktop-read');
  const stateFile = join(home, 'state_5.sqlite');
  const historyFile = join(home, 'thread_history_1.sqlite');
  let index;
  let loading;
  let seen = '';
  const stateMatches = (db) => db.prepare(
    "SELECT id, cwd, archived, name, title, first_user_message, updated_at, updated_at_ms, rollout_path FROM threads WHERE rtrim(replace(cwd, char(92), '/'), '/') = ? COLLATE NOCASE ORDER BY updated_at_ms DESC, updated_at DESC"
  ).all(workspace.replaceAll('\\', '/').replace(/\/$/, ''));
  async function update() {
    const signature = (await Promise.all([
      fingerprint(stateFile), fingerprint(stateFile + '-wal'), fingerprint(historyFile), fingerprint(historyFile + '-wal')
    ])).join('|');
    if (index && signature === seen) return index;
    const sessions = await withDesktopSnapshot(stateFile, scratch, stateMatches);
    const valid = sessions.filter((entry) => desktopId.test(entry.id));
    let turns = new Map();
    if (valid.length && await fingerprint(historyFile)) {
      turns = await withDesktopSnapshot(historyFile, scratch, (db) => {
        historySchema(db);
        const select = db.prepare(`SELECT t.turn_id, t.status, t.started_at,
          (SELECT item_json FROM thread_items WHERE thread_id=t.thread_id AND item_id=t.first_user_item_id AND length(item_json)<65536 LIMIT 1) AS question,
          (SELECT item_json FROM thread_items WHERE thread_id=t.thread_id AND item_id=t.final_agent_item_id AND length(item_json)<65536 LIMIT 1) AS answer,
          (SELECT count(*) FROM thread_items WHERE thread_id=t.thread_id AND turn_id=t.turn_id AND item_type IN ('commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch')) AS tools,
          EXISTS(SELECT 1 FROM thread_items WHERE thread_id=t.thread_id AND turn_id=t.turn_id AND item_type='contextCompaction') AS compacted
          FROM thread_turns t WHERE t.thread_id = ? ORDER BY t.rollout_ordinal`);
        return new Map(valid.map(({ id }) => [id, select.all(id).map((row) => {
          const turn = normalizeTurn({
            id: row.turn_id, status: row.status, startedAt: row.started_at,
            items: jsonItems([{ item_json: row.question }, { item_json: row.answer }])
          }, true);
          return { ...turn, tools: Array(Math.min(row.tools, 1000)).fill(null), compacted: Boolean(row.compacted) };
        })]));
      });
    }
    const result = [];
    for (const session of valid) {
      const history = turns.get(session.id) ?? [];
      result.push({
        id: session.id, source: 'desktop', cwd: session.cwd, archived: Boolean(session.archived),
        name: session.name || session.title || preview(session.first_user_message, 40) || '未命名会话',
        updated: session.updated_at_ms ?? session.updated_at * 1000,
        parent: await forkParent(home, session.rollout_path), turns: history,
        status: history.at(-1)?.status === 'inProgress' ? 'active' : 'idle',
        desktopUrl: 'codex://threads/' + session.id
      });
    }
    seen = signature;
    index = result;
    return result;
  }
  const list = () => {
    loading ??= update().finally(() => { loading = undefined; });
    return loading;
  };

  return {
    mode: 'desktop',
    capabilities: { fork: false, archive: false, create: false, send: false, desktop: true },
    list,
    async detail(threadId, turnId) {
      const thread = (await list()).find((entry) => entry.id === threadId);
      const turn = thread?.turns.find((entry) => entry.id === turnId);
      if (!turn) return undefined;
      return withDesktopSnapshot(historyFile, scratch, (db) => {
        const rows = db.prepare(`SELECT item_json, item_type FROM thread_items
          WHERE thread_id = ? AND turn_id = ? AND length(item_json) < 524288 ORDER BY rollout_ordinal LIMIT 51`).all(threadId, turnId);
        const display = rows.slice(0, 50).filter((row) => systemItems.has(row.item_type) || ['userMessage', 'agentMessage'].includes(row.item_type));
        return { ...normalizeTurn({ id: turnId, status: turn.status, startedAt: turn.time / 1000, items: jsonItems(display) }), more: rows.length > 50 };
      });
    }
  };
}
