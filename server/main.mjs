import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { demoProvider } from './demo.mjs';
import { isolatedProvider } from './codex.mjs';
import { createBrief, projectWorkspace } from './projection.mjs';
import { openStore, projectDirectory } from './store.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const publicDir = join(project, 'public');
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/graph.mjs', ['graph.mjs', 'text/javascript; charset=utf-8']]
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

class ClientError extends Error {}

async function jsonBody(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new ClientError('请求正文必须为 JSON');
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ClientError('请求过大');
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
  const root = await realpath(project);
  const mode = options.mode ?? 'demo';
  if (!['demo', 'isolated', 'desktop'].includes(mode)) throw new Error('可用模式为 demo、isolated 和 desktop');
  const directory = await projectDirectory(root, options.dataDirectory ?? '.synapse');
  const store = await openStore(join(directory, mode + '.json'));
  const provider = mode === 'demo' ? demoProvider(store) :
    mode === 'isolated' ? await isolatedProvider(root, store, options) :
    await (await import('./desktop.mjs')).desktopProvider(root, store, options);
  const refresh = async () => projectWorkspace(await provider.list(), store.read(), provider);

  async function route(request, url) {
    const path = url.pathname;
    const method = request.method;
    if (method === 'GET' && path === '/api/workspace') return refresh();
    if (method === 'GET' && path === '/api/turn') {
      const detail = await provider.detail(id(url.searchParams.get('thread')), id(url.searchParams.get('turn')));
      if (!detail) throw new ClientError('找不到该轮次');
      return detail;
    }
    if (!['POST', 'PATCH'].includes(method)) return undefined;
    const input = await jsonBody(request);
    if (method === 'POST' && path === '/api/fork') {
      if (!provider.capabilities.fork) throw new ClientError('请在个人 Codex 内创建分支');
      return provider.fork(id(input.threadId), id(input.turnId));
    }
    if (method === 'POST' && path === '/api/create') {
      if (!provider.capabilities.create) throw new ClientError('此只读连接支持在 Codex 内创建会话');
      return provider.create(string(input.name, 80), string(input.prompt, 14000));
    }
    if (method === 'POST' && path === '/api/send') {
      const prompt = string(input.prompt, 14000);
      if (!prompt) throw new ClientError('请输入要发送的内容');
      if (!provider.send) throw new ClientError('请在个人 Codex 内发送消息');
      return provider.send(id(input.threadId), prompt);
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
      const threads = (await provider.list()).map((thread) => ({ ...thread, focus: state.focus[thread.id] }));
      return createBrief(provider, threads, [...new Set(input.threadIds.map(id))], string(input.question, 500), state.decisions);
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
    if (method === 'PATCH' && path === '/api/layout') {
      const key = id(input.key);
      if (!point(input.x) || !point(input.y)) throw new ClientError('画布坐标无效');
      return store.change((state) => { state.layout[key] = { x: input.x, y: input.y }; return { ok: true }; });
    }
    if (method === 'PATCH' && path === '/api/layout/reset') {
      return store.change((state) => { state.layout = {}; return { ok: true }; });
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
      if (!response.headersSent) reply(response, error instanceof ClientError ? 400 : 409, { error: error.message });
    }
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(options.port ?? 4317, '127.0.0.1', resolve));
  } catch (error) {
    provider.close?.();
    throw error;
  }
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close: async () => {
      await provider.close?.();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const mode = process.argv[2] ?? 'demo';
  const port = process.argv[3] === undefined ? undefined : Number(process.argv[3]);
  try {
    const launch = await start({
      mode, port, model: process.env.SYNAPSE_MODEL, executable: process.env.SYNAPSE_CODEX,
      desktopHome: process.env.SYNAPSE_DESKTOP_HOME, workspaceDirectory: process.env.SYNAPSE_WORKSPACE
    });
    console.log('Codex Synapse · ' + mode + ' · ' + launch.url);
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => launch.close());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
