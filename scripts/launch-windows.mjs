import { spawn } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const folder = join(root, '.runtime/dist');
export async function launchWindows(args = []) {
  if (process.platform !== 'win32') throw new Error('独立应用适用于 Windows');
  const manifest = JSON.parse(await readFile(join(folder, 'latest.json'), 'utf8'));
  const executable = await realpath(manifest.executable);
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

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log('已启动 Codex Synapse v' + await launchWindows(process.argv.slice(2)));
  } catch (error) {
    console.error(error.code === 'ENOENT' ? '尚未生成 Windows 应用。可运行 node scripts/build-windows.mjs。' : error.message);
    process.exitCode = 1;
  }
}
