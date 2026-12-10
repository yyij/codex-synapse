import { DatabaseSync } from 'node:sqlite';
import { createReadStream, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { copyFile, mkdtemp, open, readFile, realpath, rmdir, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pipeline } from 'node:stream/promises';
import { projectDirectory } from './store.mjs';
import { isolatedProvider, normalizeTurn } from './codex.mjs';
import { preview } from './projection.mjs';
import { displayTurns } from './chat-content.mjs';

const desktopId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const toolTypes = "('commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch')";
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

async function rolloutMeta(home, path) {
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
      if (!desktopId.test(entry.payload?.id ?? '')) return null;
      const base = entry.payload.history_base;
      return {
        path: verified, id: entry.payload.id,
        parent: desktopId.test(parent ?? '') ? parent : null,
        base: base && desktopId.test(base.thread_id ?? '') && Number.isSafeInteger(base.end_byte_offset) && base.end_byte_offset > 0
          ? { threadId: base.thread_id, cutoff: base.end_byte_offset } : null
      };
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

async function turnConfiguration(path, turn) {
  if (!path || !Number.isSafeInteger(turn.offset) || turn.offset < 0) return {};
  // Codex places turn_context near turn_started. Bound the read for old or unusual rollouts.
  const stream = createReadStream(path, { start: turn.offset, end: turn.offset + 512 * 1024 });
  try {
    for await (const line of createInterface({ input: stream })) {
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      const entry = item.payload;
      if (item.type === 'event_msg' && entry?.type === 'task_started' && entry.turn_id !== turn.id) break;
      if (item.type === 'turn_context' && entry?.turn_id === turn.id) {
        return { model: entry.model ?? null, reasoningEffort: entry.effort ?? entry.reasoning_effort ?? null };
      }
    }
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
  } finally { stream.destroy(); }
  return {};
}

function historySchema(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'thread_turns'").get() ||
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'thread_items'").get()) {
    throw new Error('桌面会话数据库的结构与此版本不兼容');
  }
}

export function desktopPathKey(path) {
  if (typeof path !== 'string') return '';
  if (process.platform !== 'win32') return path;
  return path.replaceAll('\\', '/').replace(/^\/\/\?\/UNC\//i, '//')
    .replace(/^\/\/\?\//, '').replace(/\/+$/, '').toLowerCase();
}

function publicSession(row) {
  if (!desktopId.test(row.id) || !row.cwd || !isAbsolute(row.cwd)) return false;
  if (/^(guardian(?:_review)?|sub_?agent|internal)(?:_|$)/i.test(row.thread_source ?? '')) return false;
  return !/^\{\s*"(?:sub_?agent|internal)"\s*:/i.test(row.source ?? '');
}

async function desktopAssignments(file, home) {
  const state = await readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  const aliases = Object.entries(state?.['app-server-project-id-by-legacy-project-id-by-host'] ?? {})
    .find(([host]) => host.startsWith('local:') && desktopPathKey(host.slice(6)) === desktopPathKey(home))?.[1] ?? {};
  const hosts = state?.['thread-project-membership-host-ids'] ?? {};
  return new Map(Object.entries(state?.['thread-project-assignments'] ?? {})
    .filter(([id, value]) => value?.projectKind === 'local' && (!hosts[id] || hosts[id] === 'local'))
    .map(([id, value]) => [id, aliases[value.projectId] ?? value.projectId]));
}

function readDesktopIndex(db, workspace, includeProjects, requestedProject, assignments) {
  const columns = db.prepare('PRAGMA table_info(threads)').all();
  const names = new Set(columns.map(({ name }) => name));
  const extras = ['project_id', 'source', 'thread_source', 'attached_thread_parent_id', 'model', 'reasoning_effort']
    .map((name) => names.has(name) ? name : 'NULL AS ' + name).join(', ');
  const fields = 'id, cwd, archived, name, title, first_user_message, updated_at, updated_at_ms, rollout_path, ' + extras;
  const order = ' ORDER BY updated_at_ms DESC, updated_at DESC';
  const scope = desktopPathKey(workspace);
  if (!includeProjects) {
    const prefix = scope.startsWith('//') ? '//?/unc/' + scope.slice(2) : '//?/' + scope;
    const where = process.platform === 'win32'
      ? "rtrim(replace(cwd, char(92), '/'), '/') COLLATE NOCASE IN (?, ?)" : 'cwd = ?';
    const sessions = db.prepare('SELECT ' + fields + ' FROM threads WHERE ' + where + order)
      .all(...(process.platform === 'win32' ? [scope, prefix] : [workspace]));
    return { sessions: sessions.filter(publicSession), projects: [], projectId: null };
  }

  const sessions = db.prepare('SELECT ' + fields + ' FROM threads' + order).all().filter(publicSession);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name));
  const projects = [];
  if (tables.has('projects') && tables.has('project_roots')) {
    const roots = db.prepare('SELECT project_id, path FROM project_roots ORDER BY position');
    const paths = new Map();
    for (const row of roots.all()) {
      if (!row.path || !isAbsolute(row.path)) continue;
      if (!paths.has(row.project_id)) paths.set(row.project_id, []);
      paths.get(row.project_id).push(row.path);
    }
    for (const project of db.prepare('SELECT id, name FROM projects ORDER BY position').all()) {
      const members = paths.get(project.id);
      if (members?.length) projects.push({ id: project.id, name: project.name, roots: members, threads: [] });
    }
  }
  const hasRegisteredProjects = projects.length > 0;
  const byId = new Map(projects.map((project) => [project.id, project]));
  const byPath = new Map();
  for (const project of projects) {
    for (const key of new Set(project.roots.map(desktopPathKey))) {
      if (!byPath.has(key)) byPath.set(key, []);
      byPath.get(key).push(project);
    }
  }
  const fallback = new Map();
  const group = (path) => {
    const key = desktopPathKey(path);
    if (!fallback.has(key)) {
      const project = { id: null, name: basename(path) || path, roots: [path], threads: [] };
      fallback.set(key, project);
      projects.push(project);
    }
    return fallback.get(key);
  };
  const candidates = byPath.get(scope) ?? [];
  const requested = byId.get(requestedProject);
  const current = candidates.includes(requested) ? requested :
    candidates.find((project) => desktopPathKey(project.roots[0]) === scope) ?? candidates[0] ?? group(workspace);
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));
  function owner(row, trail = new Set()) {
    if (!row || trail.has(row.id)) return undefined;
    const assigned = row.project_id || assignments.get(row.id);
    if (assigned) return byId.get(assigned);
    trail.add(row.id);
    const parent = owner(sessionsById.get(row.attached_thread_parent_id), trail);
    if (parent) return parent;
    const matches = byPath.get(desktopPathKey(row.cwd));
    return matches?.length === 1 ? matches[0] : undefined;
  }
  const visible = [];
  for (const row of sessions) {
    const key = desktopPathKey(row.cwd);
    const owners = byPath.get(key) ?? [];
    const assigned = row.project_id || assignments.get(row.id);
    const project = owner(row);
    if (project === current || (!assigned && !owners.length && !current.id && key === scope)) visible.push(row);
    if (row.archived) continue;
    const catalogProject = project ?? (hasRegisteredProjects ? null : group(row.cwd));
    catalogProject?.threads.push({
      id: row.id, name: row.name || row.title || preview(row.first_user_message, 60) || '未命名会话'
    });
  }
  return { sessions: visible, projects, projectId: current.id };
}

export async function desktopProvider(root, store, options = {}) {
  const { desktopHome = join(homedir(), '.codex'), workspaceDirectory = root } = options;
  const home = await realpath(desktopHome);
  const workspace = await realpath(workspaceDirectory);
  const scratch = await projectDirectory(root, '.runtime/desktop-read');
  const writer = options.nativeWriter;
  const stateFile = join(home, 'state_5.sqlite');
  const historyFile = join(home, 'thread_history_1.sqlite');
  const metadataFile = join(home, '.codex-global-state.json');
  let index;
  let loading;
  let importing = Promise.resolve();
  let seen = '';
  let projects = [];
  let projectId;
  let enginePromise;
  let selectedModel = store.read().settings?.defaultModel || options.model || '';
  let syncMode = store.read().settings?.syncMode === 'browse' ? 'browse' : 'sync';
  const capabilities = {
    fork: true, archive: true, create: Boolean(writer) && syncMode === 'sync',
    send: Boolean(writer || options.model) && syncMode === 'sync',
    desktop: true, isolatedFork: true, nativeWrites: Boolean(writer) && syncMode === 'sync',
    projectCreate: Boolean(writer) && syncMode === 'sync', model: selectedModel || null
  };
  const engine = () => {
    enginePromise ??= isolatedProvider(root, store, { ...options, experimental: true }).catch((error) => {
      enginePromise = undefined;
      throw error;
    });
    return enginePromise;
  };
  async function update() {
    const signature = (await Promise.all([
      fingerprint(stateFile), fingerprint(stateFile + '-wal'), fingerprint(historyFile), fingerprint(historyFile + '-wal'), fingerprint(metadataFile)
    ])).join('|');
    if (index && signature === seen) return index;
    const assignments = options.nativeDesktop ? await desktopAssignments(metadataFile, home) : new Map();
    const state = await withDesktopSnapshot(stateFile, scratch, (db) =>
      readDesktopIndex(db, workspace, options.nativeDesktop, options.projectId, assignments));
    const { sessions } = state;
    const valid = sessions.filter((entry) => desktopId.test(entry.id));
    let turns = new Map();
    if (valid.length && await fingerprint(historyFile)) {
      turns = await withDesktopSnapshot(historyFile, scratch, (db) => {
        historySchema(db);
        const hasOffset = db.prepare('PRAGMA table_info(thread_turns)').all().some(({ name }) => name === 'rollout_byte_offset');
        const select = db.prepare(`SELECT t.turn_id, t.status, t.started_at, t.rollout_end_byte_offset, t.first_user_item_id,
          ${hasOffset ? 't.rollout_byte_offset' : 'NULL'} AS rollout_offset,
          (SELECT item_json FROM thread_items WHERE thread_id=t.thread_id AND item_id=t.first_user_item_id AND length(item_json)<65536 LIMIT 1) AS question,
          (SELECT item_json FROM thread_items WHERE thread_id=t.thread_id AND item_id=t.final_agent_item_id AND length(item_json)<65536 LIMIT 1) AS answer,
          (SELECT count(*) FROM thread_items WHERE thread_id=t.thread_id AND turn_id=t.turn_id AND item_type IN ${toolTypes}) AS tools,
          (SELECT count(*) FROM thread_items WHERE thread_id=t.thread_id AND turn_id=t.turn_id AND item_type='userMessage') AS users,
          EXISTS(SELECT 1 FROM thread_items WHERE thread_id=t.thread_id AND turn_id=t.turn_id AND item_type='contextCompaction') AS compacted
          FROM thread_turns t WHERE t.thread_id = ? ORDER BY t.rollout_ordinal`);
        return new Map(valid.map(({ id }) => [id, select.all(id).map((row) => {
          const turn = normalizeTurn({
            id: row.turn_id, status: row.status, startedAt: row.started_at,
            items: jsonItems([{ item_json: row.question }, { item_json: row.answer }])
          }, true, workspace);
          return {
            ...turn, origin: id, tools: Array(Math.min(row.tools, 1000)).fill(null), compacted: Boolean(row.compacted),
            hasUser: Boolean(row.first_user_item_id || row.users), supplements: Math.max(0, row.users - 1),
            offset: row.rollout_offset, cutoff: row.rollout_end_byte_offset,
            canFork: Number.isSafeInteger(row.rollout_end_byte_offset) && row.rollout_end_byte_offset > 0
          };
        })]));
      });
    }
    const result = [];
    for (const session of valid) {
      const history = turns.get(session.id) ?? [];
      const rollout = await rolloutMeta(home, session.rollout_path);
      const eligible = rollout?.id === session.id;
      result.push({
        id: session.id, source: 'desktop', cwd: session.cwd, archived: Boolean(session.archived),
        model: session.model || null,
        reasoningEffort: session.reasoning_effort || null,
        name: session.name || session.title || preview(session.first_user_message, 40) || '未命名会话',
        updated: session.updated_at_ms ?? session.updated_at * 1000,
        parent: (eligible ? rollout.parent : null) ?? session.attached_thread_parent_id,
        kind: session.attached_thread_parent_id || /^side(?:_?chat)?$/i.test(session.thread_source ?? '') ? 'side' : null,
        base: eligible ? rollout.base : null, turns: history,
        snapshot: eligible ? rollout.path : null, canFork: eligible, canSend: Boolean(writer), canArchive: Boolean(writer),
        status: history.at(-1)?.status === 'inProgress' ? 'active' : 'idle',
        desktopUrl: 'codex://threads/' + session.id
      });
    }
    const byId = new Map(result.map((thread) => [thread.id, thread]));
    const assembled = new Set();
    function assemble(thread, trail = new Set()) {
      if (assembled.has(thread.id)) return;
      if (trail.has(thread.id)) { thread.canFork = false; return; }
      trail.add(thread.id);
      const parent = byId.get(thread.parent);
      if (thread.base) {
        const baseThread = byId.get(thread.base.threadId);
        if (!baseThread || trail.has(baseThread.id)) { thread.canFork = false; return; }
        assemble(baseThread, trail);
        const cut = baseThread.turns.findIndex((turn) =>
          turn.origin === baseThread.id && Number.isSafeInteger(turn.cutoff) && Math.abs(turn.cutoff - thread.base.cutoff) <= 1);
        if (cut < 0) { thread.canFork = false; return; }
        const inherited = baseThread.turns.slice(0, cut + 1);
        thread.anchor = { threadId: baseThread.id, turnId: inherited.at(-1).id };
        if (thread.turns[0]?.id !== inherited[0]?.id) thread.turns = [...inherited, ...thread.turns];
        thread.canFork &&= baseThread.canFork;
        assembled.add(thread.id);
        return;
      }
      if (!parent) { assembled.add(thread.id); return; }
      assemble(parent, trail);
      let index = 0;
      while (index < thread.turns.length && thread.turns[index].id === parent.turns[index]?.id) index++;
      if (index) thread.anchor = { threadId: parent.id, turnId: parent.turns[index - 1].id };
      assembled.add(thread.id);
    }
    for (const thread of result) assemble(thread);
    for (const thread of result) thread.turns = displayTurns(thread.turns);
    seen = signature;
    index = result;
    projects = state.projects;
    projectId = state.projectId;
    return result;
  }
  const desktopList = () => {
    loading ??= update().finally(() => { loading = undefined; });
    return loading;
  };
  const lists = async () => {
    const personal = (await desktopList()).map((thread) => {
      const active = writer?.active?.(thread.id);
      const latest = thread.turns.at(-1);
      return {
        ...thread, status: active ? 'active' : thread.status,
        turns: active?.answer && latest?.nativeIds?.includes(active.turnId) && latest.status === 'inProgress'
          ? [...thread.turns.slice(0, -1), { ...latest, answer: active.answer, liveLength: active.answer.length }] : thread.turns,
        activeTurnId: active?.turnId ?? (thread.status === 'active' ? latest?.nativeIds?.at(-1) ?? latest?.id : null),
        canControl: Boolean(active || writer?.shared), canDelete: Boolean(writer)
      };
    });
    const detached = Object.keys(store.read().anchors);
    if (!detached.length) return personal;
    const isolated = await (await engine()).list();
    const ids = new Set(personal.map((thread) => thread.id));
    const branches = new Set(detached);
    return [...personal, ...isolated.filter((thread) => branches.has(thread.id) && !ids.has(thread.id))];
  };
  const isFork = (id) => Object.hasOwn(store.read().anchors, id);
  async function personalThread(id) {
    const thread = (await desktopList()).find((entry) => entry.id === id);
    if (!thread || !writer) throw new Error('请在 Codex 中操作该会话');
    return thread;
  }

  return {
    mode: 'desktop',
    capabilities,
    models() {
      if (writer?.models) return writer.models(workspace);
      return options.model ? engine().then((provider) => provider.models()) : [];
    },
    settings() { return { syncMode, defaultModel: selectedModel, models: selectedModel ? [selectedModel] : [] }; },
    setSettings(value = {}) {
      syncMode = value.syncMode === 'browse' ? 'browse' : 'sync';
      selectedModel = typeof value.defaultModel === 'string' ? value.defaultModel.trim().slice(0, 120) : selectedModel;
      capabilities.fork = syncMode === 'sync';
      capabilities.archive = Boolean(writer) && syncMode === 'sync';
      capabilities.create = Boolean(writer) && syncMode === 'sync';
      capabilities.send = Boolean(writer || selectedModel || options.model) && syncMode === 'sync';
      capabilities.nativeWrites = Boolean(writer) && syncMode === 'sync';
      capabilities.projectCreate = Boolean(writer) && syncMode === 'sync';
      capabilities.model = selectedModel || null;
      return this.settings();
    },
    list: lists,
    async catalog() { await desktopList(); return projects; },
    async projectIdentity() { await desktopList(); return projectId ?? null; },
    async createProject(name, directory = workspace) {
      if (!capabilities.projectCreate) throw new Error('当前为只读模式，无法创建 Codex 项目');
      return writer.project(directory, name);
    },
    close: async () => { if (enginePromise) await (await enginePromise.catch(() => null))?.close(); },
    async detail(threadId, turnId) {
      if (isFork(threadId) || store.read().manager?.threadId === threadId) return (await engine()).detail(threadId, turnId);
      const thread = (await desktopList()).find((entry) => entry.id === threadId);
      const turn = thread?.turns.find((entry) => entry.id === turnId || entry.nativeIds?.includes(turnId));
      if (!turn) return undefined;
      if (turn.status === 'inProgress') {
        writer?.observe?.(thread.cwd, threadId, turn.nativeIds?.at(-1) ?? turn.id).catch(() => {});
      }
      const originThread = (await desktopList()).find((entry) => entry.id === (turn.origin ?? threadId));
      const metadata = await turnConfiguration(originThread?.snapshot, turn);
      return withDesktopSnapshot(historyFile, scratch, (db) => {
        const origin = turn.origin ?? threadId;
        const ids = JSON.stringify(turn.nativeIds ?? [turnId]);
        const messages = db.prepare(`WITH first_messages AS (
          SELECT item_id, item_json, rollout_ordinal FROM thread_items
          WHERE thread_id = ? AND turn_id IN (SELECT value FROM json_each(?)) AND length(item_json) < 524288
            AND (item_type = 'userMessage' OR (item_type = 'agentMessage'
              AND CASE WHEN json_valid(item_json) THEN json_extract(item_json, '$.phase') IS NOT 'commentary' END))
          ORDER BY rollout_ordinal LIMIT 51
        ), endpoints AS (
          SELECT i.item_id, i.item_json, i.rollout_ordinal FROM thread_turns t
          JOIN thread_items i ON i.thread_id = t.thread_id AND i.turn_id = t.turn_id
            AND i.item_id IN (t.first_user_item_id, t.final_agent_item_id)
          WHERE t.thread_id = ? AND t.turn_id IN (SELECT value FROM json_each(?)) AND length(i.item_json) < 524288
        )
        SELECT * FROM first_messages UNION SELECT * FROM endpoints ORDER BY rollout_ordinal`).all(origin, ids, origin, ids);
        const tools = db.prepare(`SELECT item_json FROM thread_items
          WHERE thread_id = ? AND turn_id IN (SELECT value FROM json_each(?)) AND item_type IN ${toolTypes}
            AND length(item_json) < 524288 ORDER BY rollout_ordinal LIMIT 51`).all(origin, ids);
        const items = jsonItems([...messages, ...tools.slice(0, 50)]);
        const round = normalizeTurn({ id: turnId, status: turn.status, startedAt: turn.time / 1000, items }, false, thread.cwd);
        const live = writer?.active?.(threadId);
        if (live?.answer && turn.nativeIds?.includes(live.turnId) && turn.status === 'inProgress' && !round.answer) {
          round.answer = live.answer;
          round.messages.push({ role: 'assistant', text: live.answer });
        }
        return {
          ...round,
          ...metadata, compacted: turn.compacted, more: tools.length > 50 || messages.length > 50
        };
      });
    },
    async fork(threadId, turnId) {
      if (isFork(threadId)) return (await engine()).fork(threadId, turnId);
      const desktop = await desktopList();
      const thread = desktop.find((entry) => entry.id === threadId);
      const turn = thread?.turns.find((entry) => entry.id === turnId || entry.nativeIds?.includes(turnId));
      if (!thread?.snapshot || !thread.canFork || turn?.origin !== threadId || turn.status !== 'completed' || !turn.canFork) {
        throw new Error('此桌面轮次缺少已完成的本地会话文件，可在 Codex 中打开原会话');
      }
      const lastNativeTurn = turn.nativeIds?.at(-1) ?? turnId;
      if (writer) return writer.fork(thread.cwd, threadId, lastNativeTurn);
      const operation = importing.then(async () => {
        const scratchCopy = await mkdtemp(join(scratch, 'fork-'));
        const copied = [];
        async function copyPrefix(session, cutoff) {
          const copy = join(scratchCopy, basename(session.snapshot));
          const revalidated = await rolloutMeta(home, session.snapshot);
          if (revalidated?.id !== session.id) throw new Error('源会话文件已变化，请刷新后再试');
          const before = await fingerprint(revalidated.path);
          copied.push(copy);
          await pipeline(createReadStream(revalidated.path, { end: cutoff - 1 }), createWriteStream(copy, { flags: 'wx' }));
          if ((await stat(copy)).size !== cutoff || before !== await fingerprint(revalidated.path)) {
            throw new Error('桌面正在写入该会话，请稍后重试');
          }
          return copy;
        }
        try {
          const connection = await engine();
          const lineage = new Set([threadId]);
          for (let base = thread.base; base;) {
            const parent = desktop.find((entry) => entry.id === base.threadId);
            if (!parent?.snapshot || lineage.has(parent.id)) throw new Error('找不到完整的分支来源，可在个人 Codex 打开原会话');
            lineage.add(parent.id);
            await connection.retainSource(await copyPrefix(parent, base.cutoff));
            base = parent.base;
          }
          return await connection.importFork(threadId, lastNativeTurn, await copyPrefix(thread, turn.cutoff));
        } finally {
          for (const copy of copied) await unlink(copy).catch((error) => { if (error.code !== 'ENOENT') throw error; });
          await rmdir(scratchCopy);
        }
      });
      importing = operation.catch(() => {});
      return operation;
    },
    async create(name, prompt, model, effort) {
      if (!capabilities.create) throw new Error('当前为只读模式，无法创建会话');
      await desktopList();
      return writer.create(workspace, projectId, name, prompt, model || selectedModel, effort);
    },
    async send(threadId, prompt, model, effort) {
      if (!capabilities.send) throw new Error('当前为只读模式，无法发送消息');
      if (isFork(threadId) || store.read().manager?.threadId === threadId) return (await engine()).send(threadId, prompt, model, effort);
      const thread = await personalThread(threadId);
      if (thread.archived) throw new Error('请先恢复已归档的会话');
      return writer.send(thread.cwd, threadId, prompt, model || thread.model || selectedModel, effort);
    },
    async control(action, threadId, turnId, prompt) {
      if (isFork(threadId)) return (await engine()).control(action, threadId, turnId, prompt);
      const thread = await personalThread(threadId);
      return writer.control(thread.cwd, action, threadId, turnId, prompt);
    },
    async createManager() {
      return (await engine()).createManager();
    },
    async turnState(threadId, turnId) {
      return (await engine()).turnState(threadId, turnId);
    },
    async archive(threadId, archived) {
      if (isFork(threadId)) return (await engine()).archive(threadId, archived);
      const thread = await personalThread(threadId);
      return writer.archive(thread.cwd, threadId, archived);
    }
  };
}
