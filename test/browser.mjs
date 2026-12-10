import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { start } from '../server/main.mjs';
import { initialState } from '../server/store.mjs';
import { removeFixture } from './scratch.mjs';
import { verifyCanvasInteraction } from './canvas-interaction.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = resolve(root, '.runtime/qa');
const browsers = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium'
];
let executable;
for (const candidate of process.env.SYNAPSE_BROWSER ? [process.env.SYNAPSE_BROWSER] : browsers) {
  if (await access(candidate).then(() => true, () => false)) { executable = candidate; break; }
}
if (!executable) throw new Error('请通过 SYNAPSE_BROWSER 指定 Chromium 浏览器');

async function until(check, error, timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(70);
  }
  throw new Error(error);
}

await mkdir(output, { recursive: true });
const profile = await mkdtemp(join(output, 'browser-'));
const dataDirectory = '.runtime/qa/data-' + randomUUID();
const app = await start({ port: 0, dataDirectory });
const browser = spawn(executable, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--disable-default-apps', '--disable-background-networking',
  '--disable-crash-reporter', '--disable-sync', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + profile, 'about:blank'
], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile } });
let startupError;
let diagnostics = '';
browser.on('error', (error) => { startupError = error; });
browser.stderr.setEncoding('utf8');
browser.stderr.on('data', (chunk) => { diagnostics = (diagnostics + chunk).slice(-4000); });
let socket;
let large;
let largeDirectory;
try {
  let port;
  try {
    port = await until(async () => {
      if (startupError) throw startupError;
      if (browser.exitCode !== null || browser.signalCode !== null) {
        throw new Error('进程已退出（' + (browser.exitCode ?? browser.signalCode) + '）');
      }
      const info = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      return /^\d+$/.test(info.split(/\r?\n/)[0]) ? info.split(/\r?\n/)[0] : false;
    }, '25 秒内未收到 DevTools 端口', 25000);
  } catch (error) {
    throw new Error('Chromium 启动失败（' + executable + '）\n' + error.message +
      (diagnostics.trim() ? '\n' + diagnostics.trim() : ''), { cause: error });
  }
  const targets = await fetch('http://127.0.0.1:' + port + '/json/list').then((response) => response.json());
  socket = new WebSocket(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  const pending = new Map();
  const browserErrors = [];
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') browserErrors.push(message.params.exceptionDetails);
    const callback = pending.get(message.id);
    if (callback) {
      pending.delete(message.id);
      if (message.error) callback.reject(new Error(message.error.message));
      else callback.resolve(message.result);
    }
  });
  const command = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const answer = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
    return answer.result.value;
  };
  const wait = (expression) => until(() => evaluate(expression), '页面等待超时: ' + expression);
  const click = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const input = (selector, value) => evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) +
    '); el.value = ' + JSON.stringify(value) + '; el.dispatchEvent(new Event("input", { bubbles: true })); })()');
  const screenshot = async (name) => {
    const result = await command('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(output, name + '.png'), Buffer.from(result.data, 'base64'));
  };

  await command('Runtime.enable');
  await command('Page.enable');
  await command('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: app.url });
  await wait('document.querySelectorAll(".map-card").length === 7 && !!document.querySelector("#response-text")');
  await screenshot('map-desktop');
  await verifyCanvasInteraction({ command, evaluate, wait });
  const grip = await evaluate('(() => { const r = document.querySelector("[data-key=\'demo-main:s2\'] .card-grip").getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()');
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...grip });
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: grip.x + 54, y: grip.y + 24 });
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x: grip.x + 54, y: grip.y + 24 });
  const drag = await wait('fetch("/api/workspace").then(r=>r.json()).then(v=>v.layout["demo-main:s2"] || null)');
  assert.ok(drag.x > 264 && drag.y > 0);
  const shortcut = async (key, modifiers) => {
    const windowsVirtualKeyCode = key.toUpperCase().charCodeAt(0);
    const args = { key, code: 'Key' + key.toUpperCase(), windowsVirtualKeyCode, modifiers };
    await command('Input.dispatchKeyEvent', { type: 'keyDown', ...args });
    await command('Input.dispatchKeyEvent', { type: 'keyUp', ...args });
  };
  await shortcut('z', 2);
  await wait('fetch("/api/workspace").then(r=>r.json()).then(v=>v.layout["demo-main:s2"] == null)');
  await shortcut('y', 2);
  await wait('fetch("/api/workspace").then(r=>r.json()).then(v=>v.layout["demo-main:s2"]?.x === ' + drag.x + ')');
  const beforeZoom = await evaluate('document.querySelector("#zoom-value").value');
  await click('#zoom-in');
  await wait('document.querySelector("#zoom-value").value !== ' + JSON.stringify(beforeZoom));
  await click('#center-graph');
  await click('#workspace-settings');
  await input('#dialog textarea', '验证已确认的接口\n列出下一步');
  await click('#dialog [name=snap]');
  await input('#dialog [name=root]', '#cc3300');
  await click('#dialog [type="submit"]');
  await wait('!document.querySelector("#dialog").open');
  assert.equal(await evaluate('document.querySelector("#viewport").style.getPropertyValue("--map-root")'), '#cc3300');
  await click('#workspace-settings');
  await click('#dialog [name=differentiate]');
  await click('#dialog [type="submit"]');
  await wait('document.querySelector("#viewport").style.getPropertyValue("--map-root") === "#758199"');
  await wait('!document.querySelector("#dialog").open');
  const snappedGrip = await evaluate('(() => { const r = document.querySelector("[data-key=\'demo-main:s2\'] .card-grip").getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()');
  assert.equal(await evaluate('document.elementFromPoint(' + snappedGrip.x + ',' + snappedGrip.y + ')?.className'), 'card-grip');
  assert.equal(await evaluate('fetch("/api/workspace").then(r=>r.json()).then(v=>v.mapSettings.snap)'), true);
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...snappedGrip });
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: snappedGrip.x + 32, y: snappedGrip.y + 28 });
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x: snappedGrip.x + 32, y: snappedGrip.y + 28 });
  const snapped = await wait('fetch("/api/workspace").then(r=>r.json()).then(v=>{ const p=v.layout["demo-main:s2"]; return p?.x % 20 === 0 && p?.y % 20 === 0 && p; })');
  assert.notEqual(snapped.x, drag.x);
  await input('#search', '完全不匹配的文字');
  await wait('!document.querySelector("#graph-empty").hidden');
  await click('#locate-selection');
  await wait('document.querySelector(".map-card.selected")?.dataset.key === "demo-main:s2" && !document.querySelector("#search").value');
  await click('[data-action="fork"]');
  await click('#dialog [type="submit"]');
  await wait('document.querySelector(".thread-row.active").innerText.includes("分支") && !document.querySelector("#dialog").open');
  await click('[data-action="send"]');
  await click('[data-shortcut="0"]');
  assert.equal(await evaluate('document.querySelector("#dialog textarea").value'), '验证已确认的接口');
  await input('#dialog textarea', '用低消耗模拟数据验证分支体验');
  await click('#dialog [type="submit"]');
  await wait('document.querySelector(".detail-head h2")?.innerText === "用低消耗模拟数据验证分支体验"');
  await click('[data-detail-tab="context"]');
  await click('#keep-focus');
  await input('#focus-notes', '重点检查 Windows 同步');
  await click('[data-action="save-focus"]');
  await wait('document.querySelector("#toast").textContent === "已保存分支重点"');
  await click('#overview-tab');
  await click('[data-brief-thread="demo-main"]');
  await click('[data-brief-thread="demo-perf"]');
  await input('#brief-question', '比较会话历史和性能');
  await click('#build-brief');
  await wait('document.querySelector("#brief-text")?.value.includes("比较会话历史和性能")');
  await click('#prepare-desktop-handoff');
  const draftLink = await wait('document.querySelector("#open-desktop-handoff")?.getAttribute("href")');
  const draft = new URL(draftLink);
  assert.equal(draft.protocol, 'codex:');
  assert.equal(draft.pathname, '/new');
  assert.match(draft.searchParams.get('prompt'), /handoff-[a-f0-9-]+\.md/);
  assert.doesNotMatch(draft.searchParams.get('prompt'), /比较会话历史和性能/);
  await screenshot('overview-desktop');
  await click('#manager-toggle');
  await input('#manager-message', '对照选中路线的最近结论');
  await click('#manager-form [type="submit"]');
  await wait('document.querySelector(".manager-exchange .manager-reply")?.innerText.includes("对照选中路线的最近结论")');
  await screenshot('manager-desktop');
  await evaluate('(() => { const el = document.querySelector("#manager-task"); el.value = "organize"; el.dispatchEvent(new Event("change")); })()');
  await input('#manager-message', '建议如何整理这两条会话');
  await click('#manager-form [type="submit"]');
  await wait('!!document.querySelector("[data-apply-group]")');
  await click('[data-apply-group]');
  await input('#dialog input[name="name"]', '画布实现小组');
  await click('#dialog [type="submit"]');
  await wait('!document.querySelector("#dialog").open');
  await click('#map-tab');
  await wait('document.querySelector(".sidebar-group header")?.innerText.includes("画布实现小组")');
  await click('#overview-tab');
  await click('[data-stat="branches"]');
  await wait('document.querySelector("#map-subtitle").innerText.includes("仅显示分支会话")');
  assert.equal(await evaluate('!!document.querySelector("[data-thread=\'demo-main\']")'), false);
  await click('#all-scope');
  await click('#overview-tab');
  await click('[data-manager-draft]');
  await click('#handoff');
  await input('#dialog input[name="name"]', '浏览器交接验证');
  await click('#dialog [type="submit"]');
  await wait('document.querySelector(".thread-row.active")?.innerText.includes("浏览器交接验证") && !document.querySelector("#dialog").open');
  await click('[data-thread="demo-main"]');
  await wait('document.querySelector("#response-text")?.firstChild');
  await evaluate('(() => { const node = document.querySelector("#response-text").firstChild; const r = document.createRange(); r.setStart(node, 0); r.setEnd(node, 8); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); })()');
  await click('[data-action="quote"]');
  await evaluate('document.querySelector("#dialog select").value = "demo-perf"');
  await click('#dialog [type="submit"]');
  await wait('document.querySelector(".thread-row.active")?.innerText.includes("性能与大图") && !document.querySelector("#dialog").open');
  assert.match(await evaluate('document.querySelector(".detail-head h2").textContent'), /引用「会话地图设计」第 4 轮/);
  await click('#focus-scope');
  await wait('fetch("/api/workspace").then(r=>r.json()).then(v=>v.preferences.scope === "focus")');
  await command('Page.reload');
  await wait('document.querySelector("#focus-scope")?.getAttribute("aria-pressed") === "true" && !!document.querySelector(".map-card")');
  assert.equal(await evaluate('document.querySelector("#viewport").style.getPropertyValue("--map-side")'), '#758199');
  assert.equal(await evaluate('fetch("/api/workspace").then(r=>r.json()).then(v=>v.mapSettings.snap)'), true);
  await click('#all-scope');
  await click('#center-graph');
  await click('#open-settings');
  await wait('!document.querySelector("#settings-page").hidden');
  await evaluate('document.querySelector("#settings-drag-mode").value = "card"');
  await click('#save-settings');
  await wait('document.querySelector("#toast").textContent === "已保存应用设置"');
  await screenshot('issues-11-23-settings');
  await click('#settings-back');
  await click('#locate-selection');
  await wait('!!document.querySelector(".map-card.selected .card-action-right")');
  const position = await evaluate(`(() => {
    const card = document.querySelector('.map-card.selected');
    const r = card.getBoundingClientRect();
    return { key: card.dataset.key, x: r.x + r.width / 3, y: r.y + r.height / 3, camera: document.querySelector('#stage').style.transform };
  })()`);
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: position.x, y: position.y });
  await wait('getComputedStyle(document.querySelector(".map-card.selected .card-action-right")).visibility === "visible"');
  const edgeActions = await evaluate(`(() => {
    const card = document.querySelector('.map-card.selected');
    const r = card.getBoundingClientRect();
    return card.querySelector('.card-action-right').getBoundingClientRect().left >= r.right &&
      card.querySelector('.card-action-top').getBoundingClientRect().bottom <= r.top &&
      card.querySelector('.card-action-bottom').getBoundingClientRect().top >= r.bottom;
  })()`);
  assert.equal(edgeActions, true);
  await screenshot('issues-11-23-card-actions');
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, x: position.x, y: position.y, clickCount: 1 });
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: position.x + 62, y: position.y + 34 });
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', x: position.x + 62, y: position.y + 34, clickCount: 1 });
  await wait('fetch("/api/workspace").then(r=>r.json()).then(v=>Boolean(v.layout[' + JSON.stringify(position.key) + ']))');
  assert.equal(await evaluate('document.querySelector("#stage").style.transform'), position.camera);
  await evaluate('document.querySelector("[data-pane=sessions]").dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowRight",bubbles:true}))');
  await wait('fetch("/api/workspace").then(r=>r.json()).then(v=>v.settings.sidebarWidths?.sessions > 228)');
  await click('#mode-badge');
  await click('[data-sync-mode=browse]');
  await wait('document.querySelector("#new-chat").disabled && document.querySelector("#mode-badge").textContent === "仅浏览"');
  await command('Page.reload');
  await wait('document.querySelector("#mode-badge")?.textContent === "仅浏览"');
  assert.equal(await evaluate('document.querySelector("#map-page").style.getPropertyValue("--session-size")'), '244px');
  await click('#open-settings');
  assert.equal(await evaluate('document.querySelector("#settings-drag-mode").value'), 'card');
  await click('#settings-back');
  await click('#mode-badge');
  await click('[data-sync-mode=sync]');
  await wait('!document.querySelector("#new-chat").disabled');
  await command('Emulation.setDeviceMetricsOverride', { width: 440, height: 900, deviceScaleFactor: 1, mobile: true });
  await click('#mobile-sessions');
  await click('[data-thread="demo-main"]');
  await click('#toggle-details');
  await delay(150);
  assert.ok(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'));
  assert.ok(await evaluate('parseInt(document.querySelector("#zoom-value").value) >= 76'));
  await screenshot('map-mobile');

  largeDirectory = '.runtime/qa/large-' + randomUUID();
  await mkdir(resolve(root, largeDirectory));
  const dense = {
    id: 'large-map', name: '用来验证悬停后可以滚动并预览的超长会话标题'.repeat(3), source: 'demo', updated: Date.now(), cwd: root,
    turns: Array.from({ length: 825 }, (_, index) => ({
      id: 'large-' + index, prompt: '压力测试 ' + index, answer: ('长历史压力测试和工具输出 ' + index + '\n').repeat(index === 817 ? 500 : 13),
      tools: [], status: 'completed', time: Date.now()
    }))
  };
  await writeFile(join(root, largeDirectory, 'demo.json'), JSON.stringify({ ...initialState(), demoThreads: [dense] }));
  large = await start({ port: 0, dataDirectory: largeDirectory });
  await command('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const began = Date.now();
  await command('Page.navigate', { url: large.url });
  await wait('document.querySelector("#map-subtitle")?.innerText.includes("825 张卡片") && !!document.querySelector(".map-card")');
  const firstPaint = Date.now() - began;
  assert.ok(await evaluate('document.querySelectorAll(".map-card").length < 40'), '限制屏幕外节点挂载');
  await input('#search', '压力测试 817');
  await wait('!!document.querySelector("[data-key=\'large-map:large-817\']")');
  await click('[data-key="large-map:large-817"]');
  await wait('document.querySelector("#response-text")?.textContent.length > 5000');
  await click('#locate-selection');
  const hoverLabel = async (className) => {
    const geometry = await evaluate(`(() => {
      const r = document.querySelector('[data-key="large-map:large-817"] .${className}').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    await command('Input.dispatchMouseEvent', { type: 'mouseMoved', ...geometry });
    const surface = await evaluate('document.elementFromPoint(' + geometry.x + ',' + geometry.y + ')?.className');
    assert.match(surface, new RegExp(className));
    await wait('document.querySelector(".' + className + '.preview-scroll") && !document.querySelector("#card-preview").hidden');
  };
  await hoverLabel('card-thread');
  assert.ok((await evaluate('document.querySelector("#card-preview p").textContent')).length > 45);
  await hoverLabel('card-excerpt');
  await wait('document.querySelector("#card-preview p").textContent.length > 126');
  await screenshot('issues-09-preview');
  console.log('825 轮地图首次卡片可见 ' + firstPaint + 'ms。搜索、定位和完整回复读取通过。');
  assert.deepEqual(browserErrors, []);
  console.log('Chromium 验证通过。截图：' + output);
} finally {
  socket?.close();
  browser.kill();
  await large?.close();
  await app.close();
  if (largeDirectory) await removeFixture(largeDirectory);
  await removeFixture(dataDirectory);
  await removeFixture(profile);
}
