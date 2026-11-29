import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { intersectsWorkArea, safeCodexLink } from '../desktop/window-state.mjs';
import { openStore, projectDirectory } from '../server/store.mjs';
import { removeFixture } from './scratch.mjs';

test('desktop resumes positions on connected monitors and ignores a detached display', () => {
  const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const secondary = { workArea: { x: -1600, y: 0, width: 1600, height: 880 } };
  const position = { x: -1500, y: 40, width: 1250, height: 760 };
  assert.equal(intersectsWorkArea(position, [primary]), false);
  assert.equal(intersectsWorkArea(position, [primary, secondary]), true);
  assert.equal(intersectsWorkArea({ ...position, y: NaN }, [secondary]), false);
});

test('desktop only hands recognized routes to the Codex protocol handler', () => {
  const id = randomUUID();
  assert.equal(safeCodexLink('codex://threads/' + id), true);
  assert.equal(safeCodexLink('codex://threads/new?path=D%3A%2FCode&prompt=hello'), true);
  assert.equal(safeCodexLink('codex://plugins/codex-synapse-desktop?marketplacePath=D%3A%2FCode'), true);
  assert.equal(safeCodexLink('file:///C:/Windows/calc.exe'), false);
  assert.equal(safeCodexLink('https://example.org'), false);
  assert.equal(safeCodexLink('codex://threads/new?unsafe=any'), false);
  assert.equal(safeCodexLink('codex://threads/' + id + '#anchor'), false);
});

test('windows and web using the new store both preserve each other’s updates', async (t) => {
  const name = '.runtime/test-' + randomUUID();
  const fixture = await projectDirectory(resolve('.'), name);
  t.after(() => removeFixture(fixture));
  const path = join(fixture, 'shared.json');
  const app = await openStore(path);
  const web = await openStore(path);
  await Promise.all([
    app.change((state) => { state.notes = ['保留窗口侧操作']; }),
    web.change((state) => { state.layout.card = { x: 30, y: 78 }; })
  ]);
  assert.deepEqual(app.read().layout.card, { x: 30, y: 78 });
  assert.deepEqual(web.read().notes, ['保留窗口侧操作']);
});
