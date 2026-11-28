import assert from 'node:assert/strict';
import { realpath, rm } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function removeFixture(folder) {
  const base = await realpath(fileURLToPath(new URL('../.runtime/', import.meta.url)));
  let target;
  try {
    target = await realpath(folder);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const local = relative(base, target).split(sep).join('/');
  assert.ok(!isAbsolute(local) &&
    /^(?:(?:test|native|import|desktop-source)-[a-f0-9-]{36}|qa\/(?:browser-[a-z0-9]+|(?:data|large)-[a-f0-9-]{36}))$/i.test(local),
  'test cleanup must stay within its own project fixture');
  await rm(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
}
