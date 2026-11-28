import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectDirectory } from '../server/store.mjs';

const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const directory = await projectDirectory(root, '.runtime/synapse-plugin');
const manifestDirectory = await projectDirectory(root, '.runtime/synapse-plugin/.codex-plugin');
const manifest = {
  name: 'codex-synapse-desktop',
  version,
  description: '在这台电脑上启动和查看 Codex Synapse 会话地图。',
  mcpServers: './.mcp.json',
  requires_local_executor: true,
  interface: { displayName: 'Codex Synapse' }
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
