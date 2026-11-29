import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { launch, openBrowser } from './launcher.mjs';
import { openWindowsMap, windowsStatus } from './launch-windows.mjs';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const mode = { type: 'string', enum: ['desktop', 'demo'], default: 'desktop' };
const presentation = { type: 'string', enum: ['window', 'browser'], default: process.platform === 'win32' ? 'window' : 'browser' };
const tools = [
  {
    name: 'synapse_open',
    title: '打开 Synapse 会话地图',
    description: '打开本机项目的 Synapse 会话地图。Windows 默认打开独立应用；用户明确要求网页版时使用 browser。只在用户要求打开地图时调用。',
    inputSchema: { type: 'object', properties: {
      mode, presentation,
      openBrowser: { type: 'boolean', default: true, description: '网页版是否打开浏览器。' }
    }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'synapse_status',
    title: '查看 Synapse 状态',
    description: '检查本机 Synapse 的运行状态和版本。Windows 默认查看独立应用及其当前工作区；用户明确询问网页版时使用 browser。',
    inputSchema: { type: 'object', properties: { mode, presentation }, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }
];
const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
const respond = (id, payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n');
let initialized = false;
for await (const line of reader) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    respond(null, { error: { code: -32700, message: 'Invalid JSON' } });
    continue;
  }
  if (message.id === undefined) continue;
  const { id, method, params } = message;
  if (method === 'initialize') {
    initialized = true;
    const requested = params?.protocolVersion;
    respond(id, { result: {
      protocolVersion: versions.has(requested) ? requested : '2025-11-25',
      capabilities: { tools: {} }, serverInfo: { name: 'codex-synapse-desktop', version }
    } });
  } else if (!initialized) {
    respond(id, { error: { code: -32002, message: 'Initialize before calling tools' } });
  } else if (method === 'ping') {
    respond(id, { result: {} });
  } else if (method === 'tools/list') {
    respond(id, { result: { tools } });
  } else if (method === 'tools/call') {
    try {
      const selected = tools.find((tool) => tool.name === params?.name);
      if (!selected) throw new Error('未知 Synapse 工具');
      const input = params.arguments ?? {};
      const target = input.mode ?? 'desktop';
      if (!mode.enum.includes(target)) throw new Error('地图模式必须是 desktop 或 demo');
      const start = selected.name === 'synapse_open';
      const surface = input.presentation ?? (start && input.openBrowser === false ? 'browser' : presentation.default);
      if (!presentation.enum.includes(surface)) throw new Error('可用入口为 window 和 browser');
      if (surface === 'window') {
        const result = start ? await openWindowsMap(target) : await windowsStatus();
        const text = result.running
          ? 'Synapse Windows 应用 v' + result.version + (start ? ' 已打开。' : ' 正在运行。') +
              (result.mode === 'demo' ? ' 当前为演示地图。' : ' 工作区为 ' + result.workspace + '。')
          : (start ? '已发起启动 Synapse Windows 应用，窗口仍在准备中。' : 'Synapse Windows 应用当前没有可用的会话地图。');
        respond(id, { result: {
          content: [{ type: 'text', text }],
          structuredContent: result
        } });
        continue;
      }
      const value = await launch(start ? 'start' : 'status', { mode: target });
      let failedToOpen = false;
      if (start && value.running && input.openBrowser !== false) {
        try { await openBrowser(value.url); } catch { failedToOpen = true; }
      }
      const result = { presentation: 'browser', running: value.running, version: value.version, mode: value.mode, url: value.url };
      const text = value.running ? 'Synapse 会话地图：' + value.url + (failedToOpen ? '\n请用浏览器手动打开。' : '') :
        value.conflict ? '默认端口由另一个服务占用。' : 'Synapse 目前没有运行。';
      respond(id, { result: { content: [{ type: 'text', text }], structuredContent: result } });
    } catch (error) {
      respond(id, { result: { isError: true, content: [{ type: 'text', text: error.message }] } });
    }
  } else {
    respond(id, { error: { code: -32601, message: 'Method not found' } });
  }
}
