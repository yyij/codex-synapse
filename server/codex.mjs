import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { projectDirectory } from './store.mjs';
import { preview } from './projection.mjs';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

export function codexEnvironment(home, temp) {
  const inherited = new Set([
    'path', 'systemroot', 'systemdrive', 'windir', 'comspec', 'pathext',
    'os', 'processor_architecture', 'lang', 'lc_all'
  ]);
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.has(key.toLowerCase()))),
    CODEX_HOME: home, TMP: temp, TEMP: temp, TMPDIR: temp
  };
}

export async function connectCodex({ root, home, temp, executable = 'codex', onEvent = () => {}, onDiagnostic }) {
  const env = codexEnvironment(home, temp);
  if (onDiagnostic) env.RUST_LOG = 'codex_core=debug,codex_api=debug,codex_app_server=info';
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
    cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env
  });
  const pending = new Map();
  let lastId = 0;
  let diagnostics = '';
  let stopped = false;
  const rejectAll = (error) => {
    stopped = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-2000);
    onDiagnostic?.(chunk);
  });
  child.on('error', rejectAll);
  child.stdin.on('error', rejectAll);
  child.on('exit', (code) => rejectAll(new Error('Codex App Server 已退出 (' + code + ') ' + diagnostics.trim())));
  const write = (message) => child.stdin.write(JSON.stringify(message) + '\n');
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
  reader.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method) {
      if (message.id !== undefined) {
        write({ id: message.id, error: { code: -32601, message: 'The isolated Synapse client does not accept server requests.' } });
      } else {
        onEvent(message.method, message.params);
      }
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    if (stopped) {
      reject(new Error('Codex App Server 尚未连接'));
      return;
    }
    const id = ++lastId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(method + ' 超时。请刷新查看实际状态后再重试。'));
    }, 25000);
    timer.unref();
    pending.set(id, { resolve, reject, timer });
    write({ id, method, params });
  });
  try {
    await request('initialize', { clientInfo: { name: 'codex_synapse', title: 'Codex Synapse', version } });
    write({ method: 'initialized' });
  } catch (error) {
    child.kill();
    throw error;
  }
  return { request, close: () => child.kill() };
}

export function normalizeTurn(turn, summary = false) {
  const prompts = [];
  const replies = [];
  const tools = [];
  let compacted = false;
  for (const item of turn.items ?? []) {
    if (item.type === 'userMessage') {
      prompts.push(...(item.content ?? []).map((part) => part.type === 'text' ? part.text : '[附件]'));
    } else if (item.type === 'agentMessage') {
      if (item.phase !== 'commentary') replies.push(item.text);
    } else if (item.type === 'contextCompaction') {
      compacted = true;
    } else if (['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch'].includes(item.type)) {
      const name = item.command ?? item.tool ?? (item.type === 'fileChange' ? '文件改动' : '网页搜索');
      const payload = item.aggregatedOutput ?? item.result ?? item.error ?? item.changes ?? item.query;
      const detail = summary || payload == null ? '' : (typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2));
      tools.push({ name: preview(name, 150), status: item.status ?? 'completed', detail: detail.slice(0, 24000) });
    }
  }
  const prompt = prompts.join('\n');
  const answer = replies.join('\n\n');
  return {
    id: turn.id, status: turn.status, compacted, time: (turn.startedAt ?? turn.completedAt ?? 0) * 1000,
    prompt: summary ? preview(prompt, 220) : prompt.slice(0, 120000),
    answer: summary ? preview(answer, 300) : answer.slice(0, 120000),
    tools
  };
}

async function pages(rpc, method, params) {
  const data = [];
  const visited = new Set();
  let cursor;
  do {
    const page = await rpc.request(method, { ...params, ...(cursor ? { cursor } : {}) });
    data.push(...page.data);
    cursor = page.nextCursor;
    if (cursor && visited.has(cursor)) throw new Error(method + ' 返回了重复分页游标');
    if (cursor) visited.add(cursor);
  } while (cursor);
  return data;
}

export async function isolatedProvider(root, store, { model, executable, runtimeDirectory = '.runtime', onDiagnostic } = {}) {
  const [home, temp] = await Promise.all([
    projectDirectory(root, runtimeDirectory + '/codex-home'),
    projectDirectory(root, runtimeDirectory + '/codex-tmp')
  ]);
  const contexts = new Map();
  const rpc = await connectCodex({
    root, home, temp, executable, onDiagnostic,
    onEvent(method, data) {
      if (method === 'thread/tokenUsage/updated' && data?.threadId) {
        contexts.set(data.threadId, { usage: data.tokenUsage, time: Date.now() });
      }
    }
  });
  const readThreads = (archived) => pages(rpc, 'thread/list', {
    cwd: root, archived, limit: 50, sortKey: 'updated_at', modelProviders: [],
    sourceKinds: ['cli', 'vscode', 'appServer', 'exec', 'unknown']
  });
  const readTurns = (threadId) => pages(rpc, 'thread/turns/list', {
    threadId, sortDirection: 'asc', itemsView: 'summary', limit: 50
  });
  const readThread = async (threadId) => {
    const { thread } = await rpc.request('thread/read', { threadId });
    if (process.platform === 'win32' ? thread.cwd.toLowerCase() !== root.toLowerCase() : thread.cwd !== root) {
      throw new Error('该会话不属于本项目');
    }
    return thread;
  };
  const safeTurn = { cwd: root, approvalPolicy: 'never', sandbox: 'read-only' };
  return {
    mode: 'isolated',
    capabilities: { fork: true, archive: true, create: true, send: Boolean(model), desktop: false, model: model ?? null },
    close: rpc.close,
    async list() {
      const [active, archived] = await Promise.all([readThreads(false), readThreads(true)]);
      const sessions = [...active.map((t) => [t, false]), ...archived.map((t) => [t, true])];
      const result = [];
      for (let index = 0; index < sessions.length; index += 4) {
        const batch = sessions.slice(index, index + 4);
        result.push(...await Promise.all(batch.map(async ([thread, isArchived]) => ({
          id: thread.id, source: 'isolated', cwd: thread.cwd, archived: isArchived,
          name: thread.name || preview(thread.preview, 40) || '未命名会话',
          updated: thread.updatedAt * 1000, parent: thread.forkedFromId,
          status: thread.status?.type ?? 'idle', context: contexts.get(thread.id),
          turns: (await readTurns(thread.id)).map((turn) => normalizeTurn(turn, true))
        }))));
      }
      return result;
    },
    async detail(threadId, turnId) {
      await readThread(threadId);
      const page = await rpc.request('thread/items/list', { threadId, turnId, limit: 50, sortDirection: 'asc' });
      const body = normalizeTurn({ id: turnId, items: page.data.map((entry) => entry.item ?? entry) });
      if (page.nextCursor) body.more = true;
      return body;
    },
    async fork(threadId, turnId) {
      await readThread(threadId);
      const turn = (await readTurns(threadId)).find((candidate) => candidate.id === turnId);
      if (turn?.status !== 'completed') throw new Error('请选择已完成的轮次');
      const { thread } = await rpc.request('thread/fork', {
        threadId, lastTurnId: turnId, ...safeTurn, excludeTurns: true, ...(model ? { model } : {})
      });
      const anchor = { threadId, turnId };
      await store.change((state) => { state.anchors[thread.id] = anchor; });
      return { id: thread.id, anchor };
    },
    async create(name, prompt) {
      if (prompt && !model) throw new Error('先为隔离模式设置模型并登录，再发送交接内容');
      const { thread } = await rpc.request('thread/start', { ...safeTurn, ...(model ? { model } : {}) });
      if (name) await rpc.request('thread/name/set', { threadId: thread.id, name });
      if (prompt) await this.send(thread.id, prompt);
      return { id: thread.id };
    },
    async send(threadId, prompt) {
      if (!model) throw new Error('隔离模式尚未启用模型');
      const thread = await readThread(threadId);
      if (thread.status?.type === 'active') throw new Error('请等待当前轮次结束');
      await rpc.request('thread/resume', { threadId, ...safeTurn, model, excludeTurns: true });
      const { turn } = await rpc.request('turn/start', {
        threadId, model, cwd: root, approvalPolicy: 'never',
        sandboxPolicy: { type: 'readOnly' }, input: [{ type: 'text', text: prompt, text_elements: [] }]
      });
      return { id: threadId, turnId: turn.id };
    },
    async archive(threadId, archived) {
      await readThread(threadId);
      await rpc.request(archived ? 'thread/archive' : 'thread/unarchive', { threadId });
      return { id: threadId };
    }
  };
}
