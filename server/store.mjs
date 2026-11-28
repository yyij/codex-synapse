import { mkdir, readFile, realpath, rename, writeFile, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

export const initialState = () => ({
  schema: 1, layout: {}, anchors: {}, focus: {}, decisions: [], groups: [], demoThreads: null, preferences: {}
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
  let value;
  try {
    value = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('项目数据无法读取，请检查 ' + file, { cause: error });
    value = initialState();
  }
  if (value.schema !== 1) throw new Error('项目数据版本不受支持');
  let pending = Promise.resolve();
  return {
    read: () => structuredClone(value),
    change(update) {
      const operation = pending.then(async () => {
        const next = structuredClone(value);
        const result = await update(next);
        await mkdir(dirname(file), { recursive: true });
        const temp = file + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx' });
          await rename(temp, file);
        } catch (error) {
          await unlink(temp).catch(() => {});
          throw error;
        }
        value = next;
        return result;
      });
      pending = operation.catch(() => {});
      return operation;
    }
  };
}
