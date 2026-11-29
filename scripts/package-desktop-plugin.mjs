import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectDirectory } from '../server/store.mjs';

const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const directory = await projectDirectory(root, '.runtime/synapse-plugin');
const manifestDirectory = await projectDirectory(root, '.runtime/synapse-plugin/.codex-plugin');
const shortDescription = '在 Windows 独立应用中查看 Codex 会话地图、追溯分支并整理交接。';
const longDescription = [
  '把同一项目的 Codex 会话放到一张地图上。搜索会话标题和轮次摘要，按轮次查看对话和工具记录，定位分叉点，或从支持的已完成轮次创建分支。',
  '整理工作\n在「项目总览」查看会话统计、汇总选中的分支、记录项目决定或制作交接稿。可以为各个分支设置重点，让交接优先保留相关内容。',
  '开始使用\n点「立即试用」，或在本机 Work 对话中选择 Codex Synapse，再说「打开这个项目的会话地图」。Windows 上会默认打开独立应用。也可以打开演示地图，或明确说「在浏览器打开会话地图」。在应用的工作区菜单可以切换到其他 Codex 项目。',
  '使用须知\nWindows v0.8.0 起可在「本机 Codex 会话」来源中创建、接续或分叉原生会话。地图发起的轮次使用只读文件权限；若会话正由 Codex 使用，可点「在 Codex 打开」继续。网页版读取已保存的个人会话，派生的分支保存在项目隔离区。分支重点用于交接和汇总，原生上下文压缩由 Codex 管理。',
  '插件需要本机执行和 Node.js。打开独立 Windows 窗口需要项目中已有便携版，在地图内给隔离会话发送消息需要配置隔离模型。'
].join('\n\n');
const manifest = {
  name: 'codex-synapse-desktop',
  version,
  description: longDescription,
  mcpServers: './.mcp.json',
  requires_local_executor: true,
  interface: {
    displayName: 'Codex Synapse',
    shortDescription,
    longDescription,
    defaultPrompt: [
      '打开这个项目的会话地图',
      '在 Windows 应用中打开 Synapse 演示地图',
      '检查 Synapse Windows 应用是否已启动'
    ]
  }
};
const mcp = {
  mcpServers: {
    'synapse-desktop': {
      command: 'node', cwd: root, args: [join(root, 'scripts/mcp-server.mjs')]
    }
  }
};
await Promise.all([
  writeFile(join(manifestDirectory, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n'),
  writeFile(join(directory, '.mcp.json'), JSON.stringify(mcp, null, 2) + '\n')
]);
console.log('Generated project-local desktop plugin: ' + directory);
