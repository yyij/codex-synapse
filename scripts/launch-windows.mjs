import { spawn } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const folder = join(root, '.runtime/dist');
const missingRelease = '尚未生成 Windows 应用。可运行 node scripts/build-windows.mjs。';

export async function launchWindows(args = []) {
  if (process.platform !== 'win32') throw new Error('独立应用适用于 Windows');
  let manifest;
  let executable;
  try {
    manifest = JSON.parse(await readFile(join(folder, 'latest.json'), 'utf8'));
    executable = await realpath(manifest.executable);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(missingRelease, { cause: error });
    throw error;
  }
  const suffix = relative(folder, executable);
  if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep) || !suffix.endsWith(sep + 'Codex Synapse.exe')) {
    throw new Error('桌面应用的启动路径不在项目发布目录内');
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: root, env, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
  return manifest.version;
}

export async function windowsStatus(dataRoot = root) {
  const unavailable = { presentation: 'window', running: false, version: null, mode: null, workspace: null, url: null };
  const connection = await readFile(join(dataRoot, '.runtime/windows-app/connection.json'), 'utf8')
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
      throw error;
    });
  if (!connection || connection.stopped || !Number.isSafeInteger(connection.pid) || connection.pid <= 0 ||
      !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(connection.url ?? '')) return unavailable;
  try {
    process.kill(connection.pid, 0);
    const response = await fetch(connection.url + '/api/health', { signal: AbortSignal.timeout(700), redirect: 'error' });
    if (!response.ok) return unavailable;
    const { app, root: serverRoot, version, mode, workspace, launchId } = await response.json();
    const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && relative(a, b) === '';
    if (app !== 'codex-synapse' || launchId !== null || !samePath(serverRoot, dataRoot) ||
        version !== connection.version || mode !== connection.mode || !samePath(workspace, connection.workspace)) return unavailable;
    return { presentation: 'window', running: true, version, mode, workspace, url: connection.url };
  } catch {
    return unavailable;
  }
}

export async function openWindowsMap(mode) {
  const args = mode === 'desktop' ? ['--mode', mode, '--workspace', root] : ['--mode', mode];
  const release = await launchWindows(args);
  const deadline = Date.now() + 5000;
  do {
    const status = await windowsStatus();
    if (status.running && status.mode === mode && relative(root, status.workspace) === '') {
      return { ...status, launched: true };
    }
    await delay(150);
  } while (Date.now() < deadline);
  return { presentation: 'window', running: false, launched: true, version: release, mode, workspace: root, url: null };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log('已启动 Codex Synapse v' + await launchWindows(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
