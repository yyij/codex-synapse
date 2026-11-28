import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { codexEnvironment, findCodex } from './codex.mjs';
import { projectDirectory } from './store.mjs';

const allowedId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const [action, threadId] = process.argv.slice(2);
const auth = ['-c', 'cli_auth_credentials_store="file"'];
const options = {
  status: ['login', ...auth, 'status'],
  login: ['login', ...auth, '--device-auth'],
  logout: ['logout', ...auth]
};
const selected = action === 'resume' && allowedId.test(threadId ?? '')
  ? ['resume', ...auth, '--no-daemon', '-s', 'read-only', '-a', 'never',
    ...(process.env.SYNAPSE_MODEL ? ['-m', process.env.SYNAPSE_MODEL] : []), threadId]
  : Object.hasOwn(options, action) ? options[action] : null;

if (!selected) {
  console.error('用法：node server/codex-local.mjs status|login|logout|resume <threadId>');
  process.exitCode = 1;
} else {
  const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
  const home = await projectDirectory(root, '.runtime/codex-home');
  const temp = await projectDirectory(root, '.runtime/codex-tmp');
  const child = spawn(await findCodex(process.env.SYNAPSE_CODEX), selected, {
    stdio: 'inherit', env: codexEnvironment(home, temp), cwd: root
  });
  child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
}
