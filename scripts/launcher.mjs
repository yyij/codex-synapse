import { spawn } from 'node:child_process';
import { open, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { projectDirectory } from '../server/store.mjs';

const projectDir = fileURLToPath(new URL('..', import.meta.url));
const defaultPort = { desktop: 4317, demo: 4318, isolated: 4319 };
const pathKey = (name) => process.platform === 'win32' ? name?.toLowerCase() : name;

async function health(url) {
  try {
    const response = await fetch(url + '/api/health', {
      signal: AbortSignal.timeout(700), redirect: 'error', cache: 'no-store'
    });
    if (!response.ok) return { foreign: true };
    const text = await response.text();
    if (text.length > 8192) return { foreign: true };
    return JSON.parse(text);
  } catch (error) {
    if (['ECONNREFUSED', 'UND_ERR_SOCKET'].includes(error.cause?.code)) return null;
    return { foreign: true };
  }
}

async function readLease(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function openBrowser(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(url)) throw new Error('仅能打开 Synapse 的本地地址');
  const cmd = process.platform === 'win32' ? 'powershell.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', "Start-Process -FilePath '" + url + "'"] : [url];
  await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, windowsHide: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('浏览器打开失败，可手动访问 ' + url)));
  });
}

export async function launch(action, { mode = 'desktop', workspace, port = defaultPort[mode] } = {}) {
  if (!Object.hasOwn(defaultPort, mode)) throw new Error('模式可选 desktop、isolated 或 demo');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口必须是 1024 到 65535 的整数');
  const root = await realpath(projectDir);
  const source = mode === 'desktop' && workspace ? await realpath(workspace) : root;
  if (!(await stat(source)).isDirectory()) throw new Error('工作区必须是目录');
  const url = 'http://127.0.0.1:' + port;
  const data = await projectDirectory(root, '.runtime/launch');
  const file = join(data, String(port) + '.json');
  const log = join(data, String(port) + '.log');
  const same = (value) => value?.app === 'codex-synapse' && value.mode === mode &&
    pathKey(value.workspace) === pathKey(source) && pathKey(value.root) === pathKey(root);
  const describe = (value, lease) => ({
    running: same(value), url, mode, workspace: source, version: value?.version ?? null,
    managed: Boolean(same(value) && lease?.id && value.launchId === lease.id), log,
    ...(value && !same(value) ? { conflict: true } : {})
  });
  const initial = await health(url);
  const lease = await readLease(file);
  if (action === 'status') return describe(initial, lease);
  if (action === 'stop') {
    if (!initial) return describe(null, lease);
    if (!same(initial) || !lease?.id || initial.launchId !== lease.id || typeof lease.token !== 'string') {
      throw new Error('此端口上的服务不由该项目启动器管理');
    }
    const result = await fetch(url + '/api/launcher/stop', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
      headers: { Origin: url, 'X-Synapse-Launch-Token': lease.token }
    });
    if (!result.ok) throw new Error('停止请求未被服务接受');
    for (let attempt = 0; attempt < 50; attempt++) {
      const current = await health(url);
      if (!current) {
        if ((await readLease(file))?.id === lease.id) await unlink(file);
        return describe(null, null);
      }
      if (current.launchId !== lease.id) throw new Error('端口上现在是另一个服务');
      await wait(100);
    }
    throw new Error('服务正在关闭，可稍后检查状态');
  }
  if (action !== 'start') throw new Error('可用动作为 start、status、stop');
  if (same(initial)) return describe(initial, lease);
  if (initial) throw new Error(port + ' 已由另一个工作区或服务使用，请指定其它端口');
  if (lease) {
    if (Date.now() - (await stat(file)).mtimeMs < 35000) {
      for (let attempt = 0; attempt < 50; attempt++) {
        const ready = await health(url);
        if (same(ready)) return describe(ready, lease);
        if (ready) throw new Error('该端口已经由另一个服务占用');
        await wait(100);
      }
      throw new Error('启动记录尚未过期。请检查服务日志后再试：' + log);
    }
    if ((await readLease(file))?.id === lease.id) await unlink(file);
  }

  const next = { id: randomUUID(), token: randomBytes(32).toString('hex') };
  let claimed;
  let output;
  let child;
  try {
    claimed = await open(file, 'wx', 0o600);
    await claimed.writeFile(JSON.stringify(next));
    await claimed.close();
    output = await open(log, 'w');
    child = spawn(process.execPath, [join(root, 'server/main.mjs'), mode, String(port)], {
      cwd: root, detached: true, windowsHide: true, stdio: ['ignore', output.fd, output.fd],
      env: { ...process.env, SYNAPSE_WORKSPACE: source, SYNAPSE_LAUNCH_ID: next.id, SYNAPSE_LAUNCH_TOKEN: next.token }
    });
    let failure;
    child.once('error', (error) => { failure = error; });
    child.unref();
    for (let attempt = 0; attempt < 80; attempt++) {
      if (failure) throw failure;
      if (child.exitCode !== null) throw new Error('服务已退出，见 ' + log);
      const ready = await health(url);
      if (same(ready) && ready.launchId === next.id) return describe(ready, next);
      if (ready) throw new Error('端口上启动了另一个服务，见 ' + log);
      await wait(100);
    }
    throw new Error('服务启动等待超时，请用 status 检查，日志在 ' + log);
  } catch (error) {
    if (claimed && (!child || child.exitCode !== null || child.pid === undefined) &&
        (await readLease(file))?.id === next.id) await unlink(file);
    throw error;
  } finally {
    await claimed?.close();
    await output?.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { positionals, values } = parseArgs({
      options: { mode: { type: 'string' }, port: { type: 'string' }, workspace: { type: 'string' }, open: { type: 'boolean' } },
      allowPositionals: true
    });
    if (positionals.length > 1) throw new Error('只接受一个启动动作');
    const value = await launch(positionals[0] ?? 'start', {
      ...values, ...(values.port == null ? {} : { port: Number(values.port) })
    });
    console.log(JSON.stringify(value));
    if (values.open && value.running) await openBrowser(value.url);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
