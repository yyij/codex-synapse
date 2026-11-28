import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { start } from '../server/main.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = resolve(root, '.runtime/qa');
const browsers = [
  process.env.SYNAPSE_BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium'
].filter(Boolean);
let executable;
for (const candidate of browsers) {
  if (await access(candidate).then(() => true, () => false)) { executable = candidate; break; }
}
if (!executable) throw new Error('请通过 SYNAPSE_BROWSER 指定 Chromium 浏览器');

async function until(check, error) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(70);
  }
  throw new Error(error);
}

await mkdir(output, { recursive: true });
const profile = await mkdtemp(join(output, 'browser-'));
const app = await start({ port: 0, dataDirectory: '.runtime/qa/data-' + randomUUID() });
const browser = spawn(executable, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--disable-default-apps', '--disable-background-networking',
  '--disable-crash-reporter', '--disable-sync', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + profile, 'about:blank'
], { windowsHide: true, stdio: 'ignore', env: { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile } });
let socket;
try {
  const port = await until(() => readFile(join(profile, 'DevToolsActivePort'), 'utf8')
    .then((value) => value.split(/\r?\n/)[0], () => false), 'Chromium 启动失败');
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
  const grip = await evaluate('(() => { const r = document.querySelector("[data-key=\'demo-main:s2\'] .card-grip").getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()');
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...grip });
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: grip.x + 54, y: grip.y + 24 });
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x: grip.x + 54, y: grip.y + 24 });
  const drag = await wait('fetch("/api/workspace").then(r=>r.json()).then(v=>v.layout["demo-main:s2"] || null)');
  assert.ok(drag.x > 264 && drag.y > 0);
  const beforeZoom = await evaluate('document.querySelector("#zoom-value").value');
  await click('#zoom-in');
  await wait('document.querySelector("#zoom-value").value !== ' + JSON.stringify(beforeZoom));
  await click('#center-graph');
  await click('[data-action="fork"]');
  await click('#dialog [type="submit"]');
  await wait('document.querySelector(".thread-row.active").innerText.includes("分支") && !document.querySelector("#dialog").open');
  await click('[data-action="send"]');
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
  await screenshot('overview-desktop');
  await click('#handoff');
  await input('#dialog input[name="name"]', '浏览器交接验证');
  await click('#dialog [type="submit"]');
  await wait('document.querySelector(".thread-row.active")?.innerText.includes("浏览器交接验证") && !document.querySelector("#dialog").open');
  await click('#center-graph');
  await command('Emulation.setDeviceMetricsOverride', { width: 440, height: 900, deviceScaleFactor: 1, mobile: true });
  await click('#toggle-details');
  await click('#center-graph');
  await delay(150);
  assert.ok(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'));
  await screenshot('map-mobile');
  assert.deepEqual(browserErrors, []);
  console.log('Chromium 验证通过。截图：' + output);
} finally {
  socket?.close();
  browser.kill();
  await app.close();
}
