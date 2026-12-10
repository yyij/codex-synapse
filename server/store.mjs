import { readFileSync, statSync } from 'node:fs';
import { mkdir, open, readFile, realpath, rename, writeFile, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const initialState = () => ({
  schema: 1, layout: {}, anchors: {}, focus: {}, decisions: [], groups: [], demoThreads: null, preferences: {},
  mapSettings: {}, cardMeta: {}, settings: { syncMode: 'sync', defaultModel: '', reasoningEffort: '', sidebarWidths: {} }
});

export async function projectDirectory(root, fragment) {
  const directory = resolve(root, fragment);
  const inside = (path) => {
    const offset = relative(root, path);
    return offset && !isAbsolute(offset) && offset !== '..' && !offset.startsWith('..' + sep);
  };
  if (!inside(directory)) throw new Error('运行目录必须位于项目内');
  let current = root;
  for (const part of relative(root, directory).split(sep)) {
    current = resolve(current, part);
    try {
      await mkdir(current);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (relative(current, await realpath(current)) !== '') {
      throw new Error('运行目录不能通过链接重定向');
    }
  }
  return directory;
}

export async function openStore(file) {
  let value = initialState();
  let seen = null;

  function reload() {
    try {
      const info = statSync(file, { bigint: true });
      const signature = [info.ino, info.size, info.mtimeNs].join(':');
      if (signature === seen) return;
      const disk = JSON.parse(readFileSync(file, 'utf8'));
      if (disk.schema !== 1) throw new Error('项目数据版本不受支持');
      value = disk;
      seen = signature;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('项目数据无法读取，请检查 ' + file, { cause: error });
      value = initialState();
      seen = null;
    }
  }

  const lock = file + '.lock';
  async function claim() {
    for (let attempt = 0; attempt < 120; attempt++) {
      let handle;
      try {
        handle = await open(lock, 'wx');
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const raw = await readFile(lock, 'utf8').catch(() => '');
        const parts = raw.split(':');
        if (/^\d+$/.test(parts[0]) && +parts[0] > 0 && parts[2] && Date.now() - Number(parts[1]) > 5000) {
          try {
            process.kill(+parts[0], 0);
          } catch (error) {
            if (error.code === 'ESRCH' && raw === await readFile(lock, 'utf8').catch(() => '')) {
              await unlink(lock).catch(() => {});
              continue;
            }
          }
        }
        await delay(35);
        continue;
      }
      try {
        await handle.writeFile([process.pid, Date.now(), randomUUID()].join(':'));
      } catch (error) {
        await handle.close();
        await unlink(lock).catch(() => {});
        throw error;
      }
      await handle.close();
      return;
    }
    throw new Error('另一个窗口正在保存项目数据，请稍后重试');
  }
  reload();
  let pending = Promise.resolve();
  return {
    read() {
      reload();
      return structuredClone(value);
    },
    change(update) {
      const operation = pending.then(async () => {
        await mkdir(dirname(file), { recursive: true });
        await claim();
        try {
          reload();
          const next = structuredClone(value);
          const result = await update(next);
          const temp = file + '.' + randomUUID() + '.tmp';
          try {
            await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx' });
            await rename(temp, file);
          } catch (error) {
            await unlink(temp).catch(() => {});
            throw error;
          }
          value = next;
          const info = statSync(file, { bigint: true });
          seen = [info.ino, info.size, info.mtimeNs].join(':');
          return result;
        } finally {
          await unlink(lock);
        }
      });
      pending = operation.catch(() => {});
      return operation;
    }
  };
}
