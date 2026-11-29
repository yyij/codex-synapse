import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, cp, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { projectDirectory } from '../server/store.mjs';

const runtime = '45.5.0';
const distribution = 'electron-v' + runtime + '-win32-x64.zip';
const expected = '20155c8b8aa5b1f575f3757bdf21490e0bac2f19a65a26ce9ba99bcf9f2c69bd';
const source = 'https://github.com/electron/electron/releases/download/v' + runtime + '/' + distribution;
const mirror = 'https://cdn.npmmirror.com/binaries/electron/v' + runtime + '/' + distribution;
const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const run = promisify(execFile);
const { values } = parseArgs({ options: { archive: { type: 'string' }, 'no-zip': { type: 'boolean' } } });

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function download(directory) {
  const archive = join(directory, distribution);
  if (await digest(archive).catch(() => null) === expected) return archive;
  const part = archive + '.' + randomUUID() + '.part';
  try {
    const fetchArchive = (url) => run('curl.exe', ['-fsSL', '--ssl-revoke-best-effort', '--retry', '1',
      '--max-time', '120', '--output', part, url], { windowsHide: true });
    try { await fetchArchive(source); }
    catch { await fetchArchive(mirror); }
    if (await digest(part) !== expected) throw new Error('Electron 归档哈希与锁定版本不同');
    await rename(part, archive);
    return archive;
  } finally {
    await unlink(part).catch(() => {});
  }
}

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('本构建脚本适用于 Windows x64');
const vendor = await projectDirectory(root, '.runtime/windows-build/vendor');
const dist = await projectDirectory(root, '.runtime/dist');
const releaseSegment = values['no-zip'] ? 'preview' : 'release';
const releases = await projectDirectory(root, '.runtime/dist/' + releaseSegment);
const archive = values.archive ? resolve(values.archive) : await download(vendor);
if (await digest(archive) !== expected) throw new Error('Electron 归档 SHA-256 与锁定版本不同');
const name = 'Codex Synapse ' + version;
const base = join(releases, name);
const exists = await access(base).then(() => true, () => false);
const directoryName = exists ? name + ' ' + randomUUID().slice(0, 8) : name;
const location = '.runtime/dist/' + releaseSegment + '/' + directoryName;
const folder = await projectDirectory(root, location);
await run('tar.exe', ['-xf', archive, '-C', folder], { windowsHide: true });
const code = await projectDirectory(root, location + '/resources/app');
await run(process.execPath, [join(root, 'scripts/write-windows-icon.mjs')], { cwd: root, windowsHide: true });
for (const entry of ['package.json', 'LICENSE', 'desktop', 'server', 'public']) {
  await cp(join(root, entry), join(code, entry), { recursive: true, errorOnExist: true, force: false });
}
await writeFile(join(code, 'project-location.json'), JSON.stringify({ relative: relative(folder, root) }) + '\n');
await writeFile(join(folder, '启动说明.txt'), [
  '双击 Codex Synapse.exe 打开独立窗口。',
  '请保留 exe 同目录的 resources、locales 和 DLL。',
  '在 Synapse 源项目内启动会继承项目地图数据。移动整包后，数据保存在便携目录内。',
  '使用左上角的工作区按钮切换 Codex 会话或演示。Ctrl+O 选择工作区，Ctrl+K 搜索。',
  '退出窗口后，应用自动关闭自己创建的本地服务。'
].join('\r\n'), 'utf8');
const executable = join(folder, 'Codex Synapse.exe');
await rename(join(folder, 'electron.exe'), executable);
let zip = null;
if (!values['no-zip']) {
  zip = join(dist, directoryName.replaceAll(' ', '-') + '-windows-x64.zip');
  await run('tar.exe', ['-a', '-cf', zip, '-C', releases, directoryName], { windowsHide: true });
}
const build = { version, runtime, executable, zip, ...(zip ? { sha256: await digest(zip) } : {}) };
const next = join(dist, 'latest.' + randomUUID() + '.json');
await writeFile(next, JSON.stringify(build, null, 2) + '\n', { flag: 'wx' });
await rename(next, join(dist, 'latest.json'));
console.log(JSON.stringify(build, null, 2));
