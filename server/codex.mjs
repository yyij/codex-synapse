import { execFile, spawn } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, readFile, rename, stat, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { projectDirectory } from './store.mjs';
import { preview } from './projection.mjs';
import { linkedFiles, userMessage } from './chat-content.mjs';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const runFile = promisify(execFile);

export async function findCodex(executable) {
  if (executable) return executable;
  if (process.platform !== 'win32') return 'codex';
  try {
    const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); $pkg=Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1; if ($pkg) { Join-Path $pkg.InstallLocation 'app/resources/codex.exe' }"
    ], { windowsHide: true, timeout: 4500 });
    const installed = stdout.trim();
    if (installed) return installed;
  } catch {
    // Allow standalone CLI installs to resolve through PATH.
  }
  return 'codex';
}

async function prefixHash(path, count) {
  const hash = createHash('sha256');
  if (count > 0) for await (const chunk of createReadStream(path, { end: count - 1 })) hash.update(chunk);
  return hash.digest('hex');
}

async function retainRolloutPrefix(snapshot, destination) {
  try {
    await copyFile(snapshot, destination, constants.COPYFILE_EXCL);
    return;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const existing = await lstat(destination);
  if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('隔离区的源副本不是普通文件');
  const candidate = await stat(snapshot);
  const shared = Math.min(existing.size, candidate.size);
  const hashes = await Promise.all([prefixHash(snapshot, shared), prefixHash(destination, shared)]);
  if (hashes[0] !== hashes[1]) throw new Error('桌面版本与已保存分支的来源不同。可改用交接稿开新会话');
  if (candidate.size <= existing.size) return;
  const staged = destination + '.' + randomUUID() + '.tmp';
  try {
    await copyFile(snapshot, staged, constants.COPYFILE_EXCL);
    await rename(staged, destination);
  } catch (error) {
    await unlink(staged).catch(() => {});
    throw error;
  }
}

export function codexEnvironment(home, temp) {
  const inherited = new Set([
    'path', 'systemroot', 'systemdrive', 'windir', 'comspec', 'pathext',
    'os', 'processor_architecture', 'lang', 'lc_all'
  ]);
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.has(key.toLowerCase()))),
    CODEX_HOME: home, TMP: temp, TEMP: temp, TMPDIR: temp, NO_PROXY: 'localhost,127.0.0.1,::1'
  };
}

export async function connectCodex({
  root, home, temp, executable, onEvent = () => {}, onDiagnostic, experimental = false, nativeDesktop = false, socket
}) {
  const env = codexEnvironment(home, temp);
  if (nativeDesktop) {
    for (const name of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA']) {
      if (process.env[name]) env[name] = process.env[name];
    }
  }
  if (onDiagnostic) env.RUST_LOG = 'warn,codex_core=debug,codex_api=trace';
  const args = socket ? ['app-server', 'proxy', '--sock', socket] : ['app-server', '--listen', 'stdio://'];
  if (!nativeDesktop) args.push('-c', 'cli_auth_credentials_store="file"');
  const child = spawn(await findCodex(executable), args, {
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
  const closed = new Promise((resolve) => child.once('close', resolve));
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
      if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code, data: message.error.data }));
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
    await request('initialize', {
      clientInfo: { name: 'codex_synapse', title: 'Codex Synapse', version },
      ...(experimental ? { capabilities: { experimentalApi: true } } : {})
    });
    write({ method: 'initialized' });
  } catch (error) {
    child.kill();
    throw error;
  }
  let closing;
  return {
    request, closed,
    close() {
      closing ??= new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
        const timer = setTimeout(() => child.kill(), 1500);
        timer.unref();
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.stdin.end();
      });
      return closing;
    }
  };
}

export function normalizeTurn(turn, summary = false, cwd) {
  const prompts = [];
  const replies = [];
  const messages = [];
  const tools = [];
  let compacted = false;
  for (const item of turn.items ?? []) {
    if (item.type === 'userMessage') {
      const message = userMessage(item.content, cwd);
      prompts.push(summary ? message.text || (message.files.length ? '附件消息' : '') :
        [message.text, ...message.files.map(() => '[附件]')].filter(Boolean).join('\n'));
      if (!summary) messages.push({ role: 'user', ...message, text: message.text.slice(0, 120000) });
    } else if (item.type === 'agentMessage') {
      if (item.phase !== 'commentary' && item.text) {
        replies.push(item.text);
        if (!summary) messages.push({ role: 'assistant', text: item.text.slice(0, 120000), files: linkedFiles(item.text, cwd) });
      }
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
    prompt: summary ? preview(prompts[0], 220) : prompt.slice(0, 120000),
    answer: summary ? preview(answer, 300) : answer.slice(0, 120000),
    tools, hasUser: prompts.length > 0, supplements: Math.max(0, prompts.length - 1), ...(summary ? {} : { messages })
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

export async function modelCatalog(rpc) {
  return (await pages(rpc, 'model/list', { limit: 50, includeHidden: false }))
    .filter((entry) => !entry.hidden && (entry.model || entry.id))
    .map((entry) => ({
      id: entry.model || entry.id, label: entry.displayName || entry.model || entry.id,
      isDefault: Boolean(entry.isDefault), defaultEffort: entry.defaultReasoningEffort ?? '',
      efforts: (entry.supportedReasoningEfforts ?? []).map((effort) => effort.reasoningEffort).filter(Boolean)
    }));
}

export async function isolatedProvider(root, store, {
  model, executable, runtimeDirectory = '.runtime', onDiagnostic, experimental = false
} = {}) {
  let selectedModel = store.read().settings?.defaultModel || model || '';
  const [home, temp] = await Promise.all([
    projectDirectory(root, runtimeDirectory + '/codex-home'),
    projectDirectory(root, runtimeDirectory + '/codex-tmp')
  ]);
  const contexts = new Map();
  const sending = new Set();
  const rpc = await connectCodex({
    root, home, temp, executable, onDiagnostic, experimental,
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
  const capabilities = { fork: true, archive: true, create: true, send: Boolean(selectedModel), desktop: false, model: selectedModel || null };
  const safeTurn = { cwd: root, approvalPolicy: 'never', sandbox: 'read-only' };
  const fork = async ({ threadId, turnId, path }) => {
    const { thread } = await rpc.request('thread/fork', {
      threadId, lastTurnId: turnId, ...(path ? { path } : {}), ...safeTurn, excludeTurns: true, ...(selectedModel ? { model: selectedModel } : {})
    });
    const anchor = { threadId, turnId };
    await store.change((state) => { state.anchors[thread.id] = anchor; });
    return { id: thread.id, anchor };
  };
  return {
    mode: 'isolated',
    capabilities,
    models() { return modelCatalog(rpc); },
    settings() { return { syncMode: 'sync', defaultModel: selectedModel, models: selectedModel ? [selectedModel] : [] }; },
    setSettings(value = {}) {
      selectedModel = typeof value.defaultModel === 'string' ? value.defaultModel.trim().slice(0, 120) : selectedModel;
      capabilities.send = Boolean(selectedModel);
      capabilities.model = selectedModel || null;
      return { syncMode: 'sync', defaultModel: selectedModel, models: selectedModel ? [selectedModel] : [] };
    },
    close: rpc.close,
    async list() {
      const [active, archived] = await Promise.all([readThreads(false), readThreads(true)]);
      const sessions = [...active.map((t) => [t, false]), ...archived.map((t) => [t, true])];
      const result = [];
      for (let index = 0; index < sessions.length; index += 4) {
        const batch = sessions.slice(index, index + 4);
        result.push(...await Promise.all(batch.map(async ([thread, isArchived]) => ({
          id: thread.id, source: 'isolated', cwd: thread.cwd, archived: isArchived,
          model: thread.model ?? null,
          reasoningEffort: thread.reasoningEffort ?? null,
          name: thread.name || preview(thread.preview, 40) || '未命名会话',
          updated: thread.updatedAt * 1000, parent: thread.forkedFromId,
          status: thread.status?.type ?? 'idle', context: contexts.get(thread.id),
          turns: (await readTurns(thread.id)).map((turn) => normalizeTurn(turn, true))
        }))));
      }
      return result;
    },
    async detail(threadId, turnId) {
      const thread = await readThread(threadId);
      const page = await rpc.request('thread/items/list', { threadId, turnId, limit: 50, sortDirection: 'asc' });
      const body = normalizeTurn({ id: turnId, items: page.data.map((entry) => entry.item ?? entry) }, false, thread.cwd);
      if (page.nextCursor) body.more = true;
      return { ...body, ...store.read().turnConfigurations?.[threadId + ':' + turnId] };
    },
    async fork(threadId, turnId) {
      await readThread(threadId);
      const turn = (await readTurns(threadId)).find((candidate) => candidate.id === turnId);
      if (turn?.status !== 'completed') throw new Error('请选择已完成的轮次');
      return fork({ threadId, turnId });
    },
    async retainSource(verifiedCopy) {
      const name = basename(verifiedCopy);
      if (!/^rollout-[a-z\dT:-]+\.jsonl$/i.test(name)) throw new Error('会话文件名与 Codex 格式不匹配');
      const parts = name.slice(8, 18).split('-');
      if (parts.length !== 3 || parts.some((value) => !/^\d+$/.test(value))) throw new Error('会话文件名没有有效的日期');
      const sessions = await projectDirectory(root, [runtimeDirectory, 'codex-home', 'sessions', ...parts].join('/'));
      const source = join(sessions, name);
      // Paginated children read their inherited items from this local source.
      await retainRolloutPrefix(verifiedCopy, source);
      return source;
    },
    async importFork(threadId, turnId, verifiedCopy) {
      return fork({ threadId, turnId, path: await this.retainSource(verifiedCopy) });
    },
    async create(name, prompt, selected, effort) {
      const chosen = selected || selectedModel;
      if (prompt && !chosen) throw new Error('先为隔离模式设置模型并登录，再发送交接内容');
      const { thread } = await rpc.request('thread/start', { ...safeTurn, ...(chosen ? { model: chosen } : {}) });
      if (name) await rpc.request('thread/name/set', { threadId: thread.id, name });
      return prompt ? this.send(thread.id, prompt, chosen, effort) : { id: thread.id };
    },
    createManager() {
      return this.create('Synapse · 统筹对话', '');
    },
    async turnState(threadId, turnId) {
      const thread = await readThread(threadId);
      const response = await rpc.request('thread/turns/list', { threadId, itemsView: 'notLoaded', limit: 10 });
      const turn = response.data.find((item) => item.id === turnId);
      if (!turn) return;
      if (turn.status === 'completed' && thread.status?.type === 'active') return { status: 'inProgress' };
      return { status: turn.status, message: turn.error?.message };
    },
    async send(threadId, prompt, selected, effort) {
      const chosen = selected || selectedModel;
      if (!chosen) throw new Error('隔离模式尚未启用模型');
      if (sending.has(threadId)) throw new Error('此会话已有消息在发送');
      sending.add(threadId);
      try {
        const thread = await readThread(threadId);
        if (thread.status?.type === 'active') throw new Error('请等待当前轮次结束');
        const resumed = await rpc.request('thread/resume', { threadId, ...safeTurn, model: chosen, excludeTurns: true });
        const { turn } = await rpc.request('turn/start', {
          threadId, model: chosen, ...(effort ? { effort } : {}), cwd: root, approvalPolicy: 'never',
          sandboxPolicy: { type: 'readOnly' }, input: [{ type: 'text', text: prompt, text_elements: [] }]
        });
        await store.change((state) => {
          state.turnConfigurations ??= {};
          state.turnConfigurations[threadId + ':' + turn.id] = {
            model: chosen, reasoningEffort: effort || resumed.reasoningEffort || null
          };
        }).catch(console.error);
        return { id: threadId, turnId: turn.id };
      } finally {
        sending.delete(threadId);
      }
    },
    async control(action, threadId, turnId, prompt) {
      await readThread(threadId);
      return controlTurn(rpc.request, action, threadId, turnId, prompt);
    },
    async archive(threadId, archived) {
      await readThread(threadId);
      await rpc.request(archived ? 'thread/archive' : 'thread/unarchive', { threadId });
      return { id: threadId };
    }
  };
}

export async function controlTurn(request, action, threadId, turnId, prompt) {
  if (action === 'delete') await request('thread/delete', { threadId });
  if (action === 'interrupt') await request('turn/interrupt', { threadId, turnId });
  if (action === 'steer') {
    await request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text: prompt, text_elements: [] }] });
  }
  return { id: threadId, turnId };
}
