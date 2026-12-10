import { createServer } from 'node:http';
import { access, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { resolve, join, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { demoProvider } from './demo.mjs';
import { isolatedProvider } from './codex.mjs';
import { createBrief, projectWorkspace } from './projection.mjs';
import { openStore, projectDirectory } from './store.mjs';
import { createManager } from './manager.mjs';
import { checkAttachment } from './chat-content.mjs';
import { mapSettings } from '../public/map-settings.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const { version } = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'));
const publicDir = join(project, 'public');
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/graph.mjs', ['graph.mjs', 'text/javascript; charset=utf-8']],
  ['/map-settings.mjs', ['map-settings.mjs', 'text/javascript; charset=utf-8']]
]);
const MAX_BODY = 65536;
const nonIdentifier = new Set(['__proto__', 'constructor', 'prototype']);
const isId = (value) => typeof value === 'string' && /^[a-zA-Z0-9_:-]{1,170}$/.test(value) && !nonIdentifier.has(value);
const id = (value) => {
  if (!isId(value)) throw new ClientError('缺少有效的会话或轮次标识');
  return value;
};
const string = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const point = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e7;
const writeRoutes = new Set(['create', 'send', 'fork', 'archive', 'project/create', 'interrupt', 'steer', 'delete'].map((path) => '/api/' + path));

class ClientError extends Error {}

async function jsonBody(request, limit = MAX_BODY) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new ClientError('请求正文必须为 JSON');
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new ClientError('请求过大');
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed == null || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error();
    return parsed;
  } catch {
    throw new ClientError('请求正文不是 JSON 对象');
  }
}

function reply(response, status, body, type = 'application/json; charset=utf-8') {
  response.writeHead(status, {
    'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
  });
  response.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

export async function start(options = {}) {
  const root = await realpath(options.rootDirectory ?? project);
  const mode = options.mode ?? 'demo';
  if (!['demo', 'isolated', 'desktop'].includes(mode)) throw new Error('可用模式为 demo、isolated 和 desktop');
  const directory = await projectDirectory(root, options.dataDirectory ?? '.synapse');
  const workspacePath = mode === 'desktop' && options.workspaceDirectory ? await realpath(options.workspaceDirectory) : root;
  const alternate = workspacePath === root ? '' : '-' + createHash('sha256').update(workspacePath).digest('hex').slice(0, 12);
  const identity = options.projectScopedData ? '-' + createHash('sha256').update(options.projectId).digest('hex').slice(0, 12) : '';
  const store = await openStore(join(directory, mode + alternate + identity + '.json'));
  const provider = mode === 'demo' ? demoProvider(store) :
    mode === 'isolated' ? await isolatedProvider(root, store, options) :
    await (await import('./desktop.mjs')).desktopProvider(root, store, options);
  const manager = createManager(provider, store);
  const pluginPath = join(root, '.agents/plugins/marketplace.json');
  const pluginAvailable = await access(join(root, '.runtime/synapse-plugin/.codex-plugin/plugin.json')).then(() => true, () => false);
  const pluginUrl = pluginAvailable
    ? 'codex://plugins/codex-synapse-desktop?' + new URLSearchParams({ marketplacePath: pluginPath }) : null;
  const launchId = options.launchId ?? null;
  const launchToken = options.launchToken ?? null;
  let closing;
  function close() {
    closing ??= (async () => {
      await provider.close?.();
      await new Promise((resolve) => server.close(resolve));
    })();
    return closing;
  }
  const published = async () => {
    const threads = await provider.list();
    const managerId = store.read().manager?.threadId;
    return threads.filter((thread) => thread.id !== managerId);
  };
  const refresh = async () => ({
    ...projectWorkspace(await published(), store.read(), provider), version, workspacePath, pluginUrl,
    settings: { syncMode: 'sync', defaultModel: '', ...store.read().settings },
    ...(options.nativeDesktop && provider.catalog ? { desktopProjects: await provider.catalog(), projectId: await provider.projectIdentity() } : {})
  });
  async function detail(threadId, turnId) {
    const result = await provider.detail(threadId, turnId);
    if (!result) throw new ClientError('找不到该轮次');
    if (!result.messages) return result;
    const messages = await Promise.all(result.messages.map(async (message) => ({
      ...message, ...(message.files ? { files: await Promise.all(message.files.map(checkAttachment)) } : {})
    })));
    return { ...result, messages };
  }

  async function route(request, url) {
    const path = url.pathname;
    const method = request.method;
    if (method === 'GET' && path === '/api/health') {
      return { app: 'codex-synapse', version, mode, workspace: workspacePath, root, launchId };
    }
    if (method === 'POST' && path === '/api/launcher/stop') {
      const token = request.headers['x-synapse-launch-token'];
      if (!launchToken || typeof token !== 'string' || token.length !== launchToken.length ||
          Buffer.byteLength(token) !== Buffer.byteLength(launchToken) ||
          !timingSafeEqual(Buffer.from(token), Buffer.from(launchToken))) {
        throw new ClientError('此服务由另一个终端管理');
      }
      setTimeout(() => close().catch(console.error), 20).unref();
      return { ok: true };
    }
    if (method === 'GET' && path === '/api/workspace') return refresh();
    if (method === 'GET' && path === '/api/models') return { models: await provider.models?.() ?? [] };
    if (method === 'GET' && path === '/api/manager') return manager.view();
    if (method === 'GET' && path === '/api/turn') {
      return detail(id(url.searchParams.get('thread')), id(url.searchParams.get('turn')));
    }
    if (!['POST', 'PATCH'].includes(method)) return undefined;
    const input = await jsonBody(request, path === '/api/layout/changes' ? 2 * 1024 * 1024 : MAX_BODY);
    if (writeRoutes.has(path) && store.read().settings?.syncMode === 'browse') {
      throw new ClientError('当前为仅浏览模式。切换到同步模式后可操作会话。');
    }
    if (method === 'POST' && path === '/api/manager') {
      if (!Array.isArray(input.threadIds) || input.threadIds.length > 8) throw new ClientError('最多可选择 8 个会话');
      const prompt = string(input.prompt, 1500);
      if (!prompt) throw new ClientError('请输入统筹对话的问题');
      return manager.ask({ task: input.task, prompt, selectedIds: [...new Set(input.threadIds.map(id))] });
    }
    if (method === 'POST' && path === '/api/fork') {
      if (!provider.capabilities.fork) throw new ClientError('请在个人 Codex 内创建分支');
      return provider.fork(id(input.threadId), id(input.turnId));
    }
    if (method === 'POST' && path === '/api/create') {
      if (!provider.capabilities.create) throw new ClientError('此只读连接支持在 Codex 内创建会话');
      return provider.create(string(input.name, 80), string(input.prompt, 14000), string(input.model, 120), string(input.effort, 40));
    }
    if (method === 'POST' && path === '/api/project/create') {
      if (!provider.capabilities.projectCreate || !provider.createProject) throw new ClientError('当前连接不支持创建 Codex 项目');
      const name = string(input.name, 100);
      if (!name) throw new ClientError('请输入项目名称');
      let directory = workspacePath;
      if (input.directory) {
        const requested = string(input.directory, 2048);
        if (!isAbsolute(requested)) throw new ClientError('请选择绝对路径的项目文件夹');
        directory = await realpath(requested);
        if (!(await stat(directory)).isDirectory()) throw new ClientError('请选择项目文件夹');
      }
      return provider.createProject(name, directory);
    }
    if (method === 'POST' && path === '/api/send') {
      const prompt = string(input.prompt, 14000);
      if (!prompt) throw new ClientError('请输入要发送的内容');
      if (!provider.send) throw new ClientError('请在个人 Codex 内发送消息');
      if (!provider.capabilities.send) throw new Error('当前会话来源尚未启用模型或发送功能');
      return provider.send(id(input.threadId), prompt, string(input.model, 120), string(input.effort, 40));
    }
    if (method === 'POST' && ['/api/interrupt', '/api/steer', '/api/delete'].includes(path)) {
      if (!provider.control) throw new ClientError('当前连接不支持此操作');
      const action = path.slice(5);
      const threadId = id(input.threadId);
      const turnId = action === 'delete' ? undefined : id(input.turnId);
      const prompt = string(input.prompt, 14000);
      if (action === 'steer' && !prompt) throw new ClientError('请输入补充消息');
      return provider.control(action, threadId, turnId, prompt);
    }
    if (method === 'POST' && path === '/api/archive') {
      if (!provider.capabilities.archive) throw new ClientError('请在个人 Codex 内归档');
      return provider.archive(id(input.threadId), input.archived === true);
    }
    if (method === 'POST' && path === '/api/brief') {
      if (!Array.isArray(input.threadIds) || input.threadIds.length < 1 || input.threadIds.length > 8) {
        throw new ClientError('请选择 1 至 8 个会话');
      }
      const state = store.read();
      const threads = (await published()).map((thread) => ({ ...thread, focus: state.focus[thread.id] }));
      return createBrief(provider, threads, [...new Set(input.threadIds.map(id))], string(input.question, 500), state.decisions);
    }
    if (method === 'POST' && path === '/api/handoffs') {
      const text = string(input.text, 14000);
      if (!text) throw new ClientError('请先填写交接稿');
      const directory = await projectDirectory(root, (options.dataDirectory ?? '.synapse') + '/handoffs');
      const file = join(directory, 'handoff-' + randomUUID() + '.md');
      await writeFile(file, text + '\n', { flag: 'wx' });
      const parameters = new URLSearchParams({
        path: workspacePath,
        prompt: '请先阅读这份 Synapse 交接稿：' + file + '\n然后列出已确认的决定、待核实项和建议的下一步。'
      });
      return { file, codexUrl: 'codex://threads/new?' + parameters };
    }
    if (method === 'POST' && path === '/api/decisions') {
      const text = string(input.text, 1000);
      if (!text) throw new ClientError('请输入项目决定');
      const source = input.source ? { threadId: id(input.source.threadId), turnId: id(input.source.turnId) } : null;
      return store.change((state) => {
        const decision = { id: randomUUID(), text, source, time: Date.now() };
        state.decisions.push(decision);
        return decision;
      });
    }
    if (method === 'POST' && path === '/api/groups') {
      const name = string(input.name, 90);
      if (!name || !Array.isArray(input.threadIds) || !input.threadIds.length || input.threadIds.length > 80) {
        throw new ClientError('请输入分组名称并选择对应会话');
      }
      const ids = [...new Set(input.threadIds.map(id))];
      const known = new Set((await published()).map((thread) => thread.id));
      if (ids.some((id) => !known.has(id))) throw new ClientError('该分组含有当前工作区不存在的会话');
      return store.change((state) => {
        const old = state.groups ?? [];
        const existing = old.find((group) => group.name === name);
        const placed = { id: existing?.id ?? randomUUID(), name, threadIds: [...new Set([...(existing?.threadIds ?? []), ...ids])] };
        state.groups = old.filter((group) => group.id !== placed.id)
          .map((group) => ({ ...group, threadIds: group.threadIds.filter((item) => !ids.includes(item)) }))
          .filter((group) => group.threadIds.length);
        state.groups.push(placed);
        return state.groups;
      });
    }
    if (method === 'PATCH' && path === '/api/groups/remove') {
      const key = id(input.id);
      return store.change((state) => {
        state.groups = (state.groups ?? []).filter((group) => group.id !== key);
        return state.groups;
      });
    }
    if (method === 'PATCH' && path === '/api/layout') {
      const key = id(input.key);
      if (!point(input.x) || !point(input.y)) throw new ClientError('画布坐标无效');
      return store.change((state) => { state.layout[key] = { x: input.x, y: input.y }; return { ok: true }; });
    }
    if (method === 'PATCH' && path === '/api/layout/reset') {
      return store.change((state) => { state.layout = {}; return { ok: true }; });
    }
    if (method === 'PATCH' && path === '/api/layout/changes') {
      if (!Array.isArray(input.changes) || input.changes.length > 5000) throw new ClientError('布局更改无效');
      const coordinate = (value) => {
        if (value === null) return null;
        if (!point(value?.x) || !point(value?.y)) throw new ClientError('画布坐标无效');
        return { x: value.x, y: value.y };
      };
      const changes = input.changes.map((change) => ({ key: id(change?.key), from: coordinate(change?.from), to: coordinate(change?.to) }));
      return store.change((state) => {
        for (const { key, from } of changes) {
          const current = state.layout[key] ?? null;
          if (current?.x !== from?.x || current?.y !== from?.y) throw new Error('其他窗口已更改布局，请刷新后重试');
        }
        for (const { key, to } of changes) {
          if (to) state.layout[key] = to;
          else delete state.layout[key];
        }
        return state.layout;
      });
    }
    if (method === 'PATCH' && path === '/api/map-settings') {
      const settings = mapSettings(input);
      return store.change((state) => { state.mapSettings = settings; return settings; });
    }
    if (method === 'PATCH' && path === '/api/card-meta') {
      const key = id(input.key);
      const color = input.color == null || input.color === '' ? null : string(input.color, 20);
      if (color && !/^#[a-f\d]{6}$/i.test(color)) throw new ClientError('卡片颜色无效');
      return store.change((state) => {
        state.cardMeta ??= {};
        if (!input.starred && !color) delete state.cardMeta[key];
        else state.cardMeta[key] = { starred: input.starred === true, ...(color ? { color } : {}) };
        return state.cardMeta[key] ?? null;
      });
    }
    if (method === 'PATCH' && path === '/api/settings') {
      const shortcuts = input.shortcuts;
      if (shortcuts !== undefined && (!Array.isArray(shortcuts) || shortcuts.length > 8)) throw new ClientError('最多可保存 8 个快捷追问词');
      const saved = await store.change((state) => {
        state.settings ??= { syncMode: 'sync' };
        if (['sync', 'browse'].includes(input.syncMode)) state.settings.syncMode = input.syncMode;
        if (Object.hasOwn(input, 'defaultModel')) state.settings.defaultModel = string(input.defaultModel, 120);
        if (Object.hasOwn(input, 'reasoningEffort')) state.settings.reasoningEffort = string(input.reasoningEffort, 40);
        if (input.map) state.mapSettings = mapSettings(input.map);
        if (shortcuts) state.shortcuts = [...new Set(shortcuts.map((value) => string(value, 80)).filter(Boolean))];
        if (input.widths) {
          state.settings.sidebarWidths ??= {};
          for (const name of ['projects', 'sessions', 'inspector']) {
            if (Number.isFinite(input.widths[name])) state.settings.sidebarWidths[name] = Math.round(Math.min(560, Math.max(150, input.widths[name])));
          }
        }
        return state.settings;
      });
      provider.setSettings?.(saved);
      return saved;
    }
    if (method === 'PATCH' && path === '/api/preferences') {
      const camera = input.camera;
      if (!camera || !point(camera.x) || !point(camera.y) || camera.scale < .22 || camera.scale > 2.5 ||
          !Number.isFinite(camera.scale) || !Array.isArray(input.folded) || input.folded.length > 2000) {
        throw new ClientError('画布视图无效');
      }
      const preferences = {
        selected: input.selected ? id(input.selected) : null,
        folded: [...new Set(input.folded.map(id))],
        scope: input.scope === 'focus' ? 'focus' : 'all',
        camera: { x: camera.x, y: camera.y, scale: camera.scale }
      };
      return store.change((state) => { state.preferences = preferences; return preferences; });
    }
    if (method === 'PATCH' && path === '/api/shortcuts') {
      if (!Array.isArray(input.values) || input.values.length > 8) throw new ClientError('最多可以保存 8 个快捷追问词');
      const values = [...new Set(input.values.map((value) => string(value, 80)).filter(Boolean))];
      return store.change((state) => { state.shortcuts = values; return values; });
    }
    if (method === 'PATCH' && path === '/api/focus') {
      const key = id(input.threadId);
      const focus = {
        enabled: input.enabled === true, preset: ['implementation', 'debug', 'comparison'].includes(input.preset) ? input.preset : 'implementation',
        notes: string(input.notes, 2000)
      };
      return store.change((state) => { state.focus[key] = focus; return focus; });
    }
    return undefined;
  }

  const server = createServer(async (request, response) => {
    const localHost = '127.0.0.1:' + server.address().port;
    const origin = 'http://' + localHost;
    if (request.headers.host !== localHost || (request.headers.origin && request.headers.origin !== origin) ||
        request.headers['sec-fetch-site'] === 'cross-site' ||
        (!['GET', 'HEAD'].includes(request.method) && request.headers.origin !== origin)) {
      reply(response, 403, { error: '仅接受本地画布发起的请求' });
      return;
    }
    try {
      const url = new URL(request.url, origin);
      const asset = staticFiles.get(url.pathname);
      if (request.method === 'GET' && asset) {
        const content = await readFile(join(publicDir, asset[0]));
        reply(response, 200, content, asset[1]);
        return;
      }
      const result = await route(request, url);
      if (result === undefined) reply(response, 404, { error: '找不到该页面或接口' });
      else reply(response, 200, result);
    } catch (error) {
      if (!response.headersSent) reply(response, error instanceof ClientError ? 400 : 409, {
        error: error.code === -32601 ? '当前 Codex App Server 版本不支持此操作。' : error.message,
        ...(error.code === 'THREAD_BUSY' ? { code: error.code } : {})
      });
    }
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(options.port ?? 4317, '127.0.0.1', resolve));
  } catch (error) {
    await provider.close?.();
    throw error;
  }
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close, catalog: provider.catalog,
    async attachmentPath(threadId, turnId, message, file) {
      if (!Number.isSafeInteger(message) || !Number.isSafeInteger(file) || message < 0 || file < 0) throw new ClientError('附件标识无效');
      const result = await detail(id(threadId), id(turnId));
      const attachment = result.messages?.[message]?.files?.[file];
      if (!attachment?.exists) throw new ClientError('文件不存在或当前无法访问');
      return attachment.path;
    }
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const mode = process.argv[2] ?? 'demo';
  const port = process.argv[3] === undefined ? undefined : Number(process.argv[3]);
  try {
    const launch = await start({
      mode, port, model: process.env.SYNAPSE_MODEL, executable: process.env.SYNAPSE_CODEX,
      desktopHome: process.env.SYNAPSE_DESKTOP_HOME, workspaceDirectory: process.env.SYNAPSE_WORKSPACE,
      launchId: process.env.SYNAPSE_LAUNCH_ID, launchToken: process.env.SYNAPSE_LAUNCH_TOKEN
    });
    console.log('Codex Synapse · ' + mode + ' · ' + launch.url);
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => launch.close());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
