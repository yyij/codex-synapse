import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { launch, openBrowser } from './launcher.mjs';
import { launchWindows } from './launch-windows.mjs';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const mode = { type: 'string', enum: ['desktop', 'demo'], default: 'desktop' };
const tools = [
  {
    name: 'synapse_open',
    title: '打开 Synapse 会话地图',
    description: '启动本机项目的 Synapse。只在用户要求打开地图时使用。用户要求独立 Windows 窗口时，选用 window。',
    inputSchema: { type: 'object', properties: {
      mode, presentation: { type: 'string', enum: ['browser', 'window'], default: 'browser' },
      openBrowser: { type: 'boolean', default: true }
    }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'synapse_status',
    title: '查看 Synapse 状态',
    description: '检查本机 Synapse 是否已启动，返回地址和版本。',
    inputSchema: { type: 'object', properties: { mode }, additionalProperties: false },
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
      if (start && input.presentation === 'window') {
        const release = await launchWindows(['--mode', target]);
        respond(id, { result: {
          content: [{ type: 'text', text: '已发起打开 Synapse Windows 窗口。' }],
          structuredContent: { version: release, mode: target, presentation: 'window', launched: true }
        } });
        continue;
      }
      const value = await launch(start ? 'start' : 'status', { mode: target });
      let failedToOpen = false;
      if (start && value.running && input.openBrowser !== false) {
        try { await openBrowser(value.url); } catch { failedToOpen = true; }
      }
      const result = { running: value.running, version: value.version, mode: value.mode, url: value.url };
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
