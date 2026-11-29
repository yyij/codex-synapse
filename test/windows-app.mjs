import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { removeFixture } from './scratch.mjs';
import { windowsStatus } from '../scripts/launch-windows.mjs';

if (process.platform !== 'win32') throw new Error('Windows 验收须在 Windows 上运行');
const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const build = JSON.parse(await readFile(join(root, '.runtime/dist/latest.json'), 'utf8'));
const scratch = resolve(root, '.runtime', 'test-' + randomUUID());
const qa = join(root, '.runtime/qa');
const historyHome = join(scratch, 'desktop-fixture');
const runtime = join(scratch, '.runtime/windows-app');
const fixtureThread = randomUUID();
const otherThread = randomUUID();
const alternateThread = randomUUID();
const alternateWorkspace = join(scratch, '第二个项目');
await mkdir(historyHome, { recursive: true });
await mkdir(alternateWorkspace);
await mkdir(qa, { recursive: true });
const stateFile = join(historyHome, 'state_5.sqlite');
const historyFile = join(historyHome, 'thread_history_1.sqlite');
const state = new DatabaseSync(stateFile);
state.exec('CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, name TEXT, title TEXT, first_user_message TEXT, updated_at INTEGER, updated_at_ms INTEGER, rollout_path TEXT)');
const putThread = state.prepare("INSERT INTO threads VALUES (?, ?, 0, ?, '', '', 1, ?, NULL)");
putThread.run(fixtureThread, scratch, 'Windows 应用验收', 2000);
putThread.run(otherThread, scratch, '并列会话', 1000);
state.prepare("INSERT INTO threads VALUES (?, ?, 0, '第二个项目的 Codex 会话', '', '', 1, 900, NULL)").run(alternateThread, alternateWorkspace);
state.close();
const history = new DatabaseSync(historyFile);
history.exec(`CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, status TEXT, started_at INTEGER,
  first_user_item_id TEXT, final_agent_item_id TEXT, rollout_ordinal INTEGER, rollout_end_byte_offset INTEGER);
  CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, item_id TEXT, item_type TEXT, item_json TEXT, rollout_ordinal INTEGER)`);
history.prepare("INSERT INTO thread_turns VALUES (?, 'windows-test', 'completed', 1, 'q', 'a', 1, 10)").run(fixtureThread);
const put = history.prepare("INSERT INTO thread_items VALUES (?, 'windows-test', ?, ?, ?, ?)");
put.run(fixtureThread, 'q', 'userMessage', JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: '验证原生窗口读取会话' }] }), 1);
for (let index = 0; index < 55; index++) {
  put.run(fixtureThread, 'tool-' + index, 'commandExecution', JSON.stringify({
    type: 'commandExecution', command: 'fixture-command-' + index, aggregatedOutput: '夹具工具输出 ' + index
  }), index + 2);
}
put.run(fixtureThread, 'a', 'agentMessage', JSON.stringify({ type: 'agentMessage', text: '已使用本地会话夹具，验证 Codex 保存后的读取路径。' }), 57);
history.close();

function saveMoreHistory() {
  const state = new DatabaseSync(stateFile);
  const history = new DatabaseSync(historyFile);
  const newThread = randomUUID();
  try {
    state.prepare("INSERT INTO threads VALUES (?, ?, 0, 'Codex 新会话', '', '', 1, 3000, NULL)").run(newThread, scratch);
    state.prepare('UPDATE threads SET updated_at_ms = 4000 WHERE id = ?').run(otherThread);
    history.prepare("INSERT INTO thread_turns VALUES (?, 'windows-next', 'completed', 2, 'q2', 'a2', 2, 20)").run(fixtureThread);
    const put = history.prepare("INSERT INTO thread_items VALUES (?, 'windows-next', ?, ?, ?, ?)");
    put.run(fixtureThread, 'q2', 'userMessage', JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: '验证原生窗口跟进新轮次' }] }), 58);
    put.run(fixtureThread, 'a2', 'agentMessage', JSON.stringify({ type: 'agentMessage', text: '桌面保存后自动更新。' }), 59);
    return newThread;
  } finally {
    state.close();
    history.close();
  }
}

const args = ['--data-root', scratch];
const environment = {
  ...process.env, SYNAPSE_DESKTOP_HOME: historyHome, SYNAPSE_MODEL: '', TMP: scratch, TEMP: scratch,
  ELECTRON_ENABLE_LOGGING: '1'
};
delete environment.ELECTRON_RUN_AS_NODE;
delete environment.NODE_OPTIONS;
const child = spawn(build.executable, [...args, '--mode', 'demo', '--remote-debugging-port=0',
  '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows'], {
  cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe']
});
let diagnostics = '';
let socket;
for (const channel of [child.stderr, child.stdout]) {
  channel.setEncoding('utf8');
  channel.on('data', (data) => { diagnostics = (diagnostics + data).slice(-8000); });
}
const exited = once(child, 'exit');
const status = () => readFile(join(runtime, 'connection.json'), 'utf8').then(JSON.parse).catch(() => null);

async function until(check, label) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await check();
    if (value) return value;
    if (child.exitCode !== null) break;
    await delay(75);
  }
  throw new Error('Windows 应用未到达状态 ' + label + '\n' + diagnostics);
}
async function closed(url) {
  try { await fetch(url + '/api/health', { signal: AbortSignal.timeout(400) }); return false; }
  catch { return true; }
}

try {
  const demo = await until(async () => {
    const state = await status();
    return state?.mode === 'demo' && state;
  }, '启动演示服务');
  const devPort = await until(() => readFile(join(runtime, 'profile', 'DevToolsActivePort'), 'utf8')
    .then((text) => text.split(/\r?\n/)[0]).catch(() => null), '启动 CDP');
  const targets = await fetch('http://127.0.0.1:' + devPort + '/json/list').then((response) => response.json());
  const target = targets.find((entry) => entry.type === 'page');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, 'open');
  let nextId = 0;
  const requests = new Map();
  const pageErrors = [];
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') pageErrors.push(message.params.exceptionDetails);
    const request = requests.get(message.id);
    if (request) {
      requests.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
  });
  const command = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    requests.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression, { retry = false } = {}) => {
    try {
      const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    } catch (error) {
      if (retry) return undefined;
      throw error;
    }
  };
  const wait = (expression) => until(() => evaluate(expression, { retry: true }), expression);
  const click = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  async function capture(name) {
    const shot = await command('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(qa, name + '.png'), Buffer.from(shot.data, 'base64'));
  }
  await command('Runtime.enable');
  await wait('document.body.classList.contains("native-window") && document.querySelectorAll(".map-card").length === 7');
  await capture('windows-demo');
  assert.equal(await evaluate('typeof require'), 'undefined');
  assert.equal(await evaluate('window.synapseDesktop.status().then(x => x.mode)'), 'demo');
  await wait('window.synapseDesktop.status().then(x => x.visible)');
  assert.equal(await evaluate('window.synapseDesktop.status().then(x => x.pinned)'), false);
  await click('#desktop-switch');
  await wait('document.querySelector("#desktop-options").matches(":popover-open")');
  await capture('windows-workspace-menu');
  await click('[data-native-action="pin"]');
  const pinMessage = await wait('(() => { const toast = document.querySelector("#toast"); return toast?.hidden ? "" : toast.textContent; })()');
  assert.equal(pinMessage, '窗口已置顶');
  assert.equal(await evaluate('window.synapseDesktop.status().then(x => x.pinned)'), true);
  await click('#desktop-switch');
  const cardTitle = await evaluate('(() => { const r = document.querySelector(".card-title").getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()');
  const originalCamera = await evaluate('document.querySelector("#stage").style.transform');
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...cardTitle });
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: cardTitle.x + 48, y: cardTitle.y + 32 });
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x: cardTitle.x + 48, y: cardTitle.y + 32 });
  await wait('document.querySelector("#stage").style.transform !== ' + JSON.stringify(originalCamera));
  assert.equal(await evaluate('window.getSelection().toString()'), '');

  const duplicate = spawn(build.executable, args, { cwd: root, env: environment, stdio: 'ignore' });
  const [duplicateExit] = await Promise.race([once(duplicate, 'exit'), delay(9000, [-1], { ref: false })]);
  if (duplicateExit === -1) duplicate.kill();
  assert.equal(duplicateExit, 0);
  assert.equal((await status()).pid, demo.pid);

  await click('[data-native-action="desktop"]');
  await wait('document.querySelector(".map-card")?.innerText.includes("验证原生窗口读取会话")');
  const desktop = await status();
  assert.equal(desktop.mode, 'desktop');
  assert.deepEqual(await windowsStatus(scratch), {
    presentation: 'window', running: true, version: build.version, mode: 'desktop', workspace: scratch, url: desktop.url
  });
  assert.notEqual(desktop.url, demo.url);
  assert.ok(await closed(demo.url), '先前的独立服务应关闭');
  assert.equal(await evaluate('document.querySelector("a[href^=\'codex://threads/\']").href'), 'codex://threads/' + fixtureThread);
  await wait('!document.querySelector("#new-chat").disabled');
  await click('#toggle-projects');
  await wait('!document.querySelector("#codex-projects").hidden && !document.querySelector("#project-sessions").hidden');
  assert.ok(await evaluate('document.querySelector("#codex-projects").getBoundingClientRect().right <= document.querySelector("#project-sessions").getBoundingClientRect().left'));
  assert.equal(await evaluate('document.querySelectorAll(".catalog-project").length'), 2);
  await capture('windows-dual-panels');
  await click('#toggle-sessions');
  await wait('!document.querySelector("#codex-projects").hidden && document.querySelector("#project-sessions").hidden');
  await click('#toggle-projects');
  await wait('document.querySelector("#codex-projects").hidden && document.querySelector("#project-sessions").hidden && !document.querySelector("#sidebar-rail").hidden');
  await capture('windows-collapsed-panels');
  await click('#toggle-sessions');
  await wait('document.querySelector("#codex-projects").hidden && !document.querySelector("#project-sessions").hidden');
  await wait('document.querySelector("#response-text")?.textContent.includes("保存后的读取路径")');
  assert.match(await evaluate('document.querySelector("#mode-badge").title'), /上次读取 Codex 记录/);
  await capture('windows-desktop');
  await click('[data-detail-tab="tools"]');
  await wait('document.querySelectorAll(".tool-entry").length === 50');
  await click('.tool-entry summary');
  const firstCard = '[data-key="' + fixtureThread + ':windows-test"]';
  const position = await evaluate('document.querySelector(' + JSON.stringify(firstCard) + ').style.transform');
  await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers: 2 });
  await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers: 2 });
  await wait('document.activeElement?.id === "search"');
  const newThread = saveMoreHistory();
  await wait('!!document.querySelector("[data-thread=\'' + newThread + '\']") && !document.querySelector("#latest-round").hidden');
  assert.equal(await evaluate('document.activeElement.id'), 'search');
  assert.equal(await evaluate('document.querySelector(' + JSON.stringify(firstCard) + ').style.transform'), position);
  assert.equal(await evaluate('document.querySelector(".tool-entry").open'), true);
  await capture('windows-desktop-sync');
  await click('#latest-round');
  await wait('document.querySelector("#response-text")?.textContent === "桌面保存后自动更新。"');
  await rename(stateFile, stateFile + '.fixture');
  try {
    await wait('document.querySelector("#mode-badge").textContent === "桌面同步待重试"');
    assert.equal(await evaluate('document.querySelector("#response-text").textContent'), '桌面保存后自动更新。');
  } finally {
    await rename(stateFile + '.fixture', stateFile);
  }
  await wait('document.querySelector("#mode-badge").textContent === "Codex 同步"');
  assert.equal(await evaluate('window.synapseDesktop.status().then(x => x.pinned)'), true);
  await click('#toggle-projects');
  await click('[data-catalog-expand="1"]');
  await click('[data-catalog-thread="' + alternateThread + '"]');
  await wait('document.querySelector(".thread-row.active")?.innerText.includes("第二个项目的 Codex 会话")');
  assert.equal((await status()).workspace, alternateWorkspace);
  assert.equal(await evaluate('document.querySelectorAll(".thread-row").length'), 1);
  assert.equal(await evaluate('!document.querySelector("#codex-projects").hidden && !document.querySelector("#project-sessions").hidden'), true);
  await click('#desktop-switch');
  await click('[data-native-action="demo"]');
  await wait('document.querySelector("#mode-badge")?.textContent === "演示模式"');
  const demoAgain = await status();
  await click('#desktop-switch');
  await wait('!!document.querySelector("[data-native-action=recent]")');
  await evaluate('Array.from(document.querySelectorAll("[data-native-action=recent]")).find(button => button.dataset.workspacePath === ' + JSON.stringify(scratch) + ').click()');
  await wait('document.querySelector(".thread-row[data-thread=\'' + fixtureThread + '\']")?.innerText.includes("2 轮")');
  const finalDesktop = await status();
  assert.notEqual(finalDesktop.url, desktop.url);
  assert.ok(await closed(demoAgain.url));
  assert.deepEqual(pageErrors, []);

  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'if (-not (Get-Process -Id ' + child.pid + ').CloseMainWindow()) { exit 1 }'], { windowsHide: true });
  const [exit] = await Promise.race([exited, delay(9000, [-1], { ref: false })]);
  assert.equal(exit, 0, diagnostics);
  assert.equal((await status()).stopped, true);
  assert.equal((await windowsStatus(scratch)).running, false);
  assert.ok(await closed(finalDesktop.url));
  const saved = JSON.parse(await readFile(join(runtime, 'window.json'), 'utf8'));
  assert.equal(saved.mode, 'desktop');
  assert.equal(saved.pinned, true);
  console.log('Windows 可执行文件验收通过。截图保存在 ' + qa);
} finally {
  socket?.close();
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await exited.catch(() => {});
  }
  await removeFixture(scratch);
}
