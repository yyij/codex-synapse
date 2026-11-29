import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { connectCodex } from './codex.mjs';
import { projectDirectory } from './store.mjs';

export async function createDesktopWriter(root, { home, executable, model }) {
  const temp = await projectDirectory(root, '.runtime/desktop-writer');
  const opened = new Set();
  const sending = new Set();
  let stopping = false;
  const permissions = { approvalPolicy: 'never', sandbox: 'read-only' };

  async function run(workspace, operation) {
    if (stopping) throw new Error('Synapse 正在退出');
    const completed = new Set();
    let awaited;
    let finish;
    const terminal = new Promise((resolve) => { finish = resolve; });
    const rpc = await connectCodex({
      root: workspace, home, temp, executable, nativeDesktop: true, experimental: true,
      onEvent(method, payload) {
        if (method !== 'turn/completed') return;
        const key = payload.threadId + ':' + payload.turn.id;
        if (awaited === key) finish();
        else if (!awaited) completed.add(key);
      }
    });
    opened.add(rpc);
    const release = async () => {
      try { await rpc.close(); }
      finally { opened.delete(rpc); }
    };
    try {
      if (stopping) throw new Error('Synapse 正在退出');
      const result = await operation(rpc.request);
      if (result.turnId) {
        awaited = result.id + ':' + result.turnId;
        if (completed.has(awaited)) finish();
        Promise.race([terminal, rpc.closed]).then(release).catch(console.error);
      } else {
        await release();
      }
      return result;
    } catch (error) {
      await release();
      if (/already has an active writer|thread.store conflict/i.test(error.message)) {
        throw new Error('该会话正在由 Codex 使用。可点「在 Codex 打开」继续，或等它释放后再从地图发送。');
      }
      throw error;
    }
  }

  const submit = async (request, threadId, prompt, selectedModel) => {
    const { turn } = await request('turn/start', {
      threadId, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' },
      ...(selectedModel ? { model: selectedModel } : {}),
      input: [{ type: 'text', text: prompt, text_elements: [] }]
    });
    return { id: threadId, turnId: turn.id };
  };

  return {
    create(workspace, projectId, name, prompt, selectedModel = model) {
      if (!prompt) throw new Error('请先输入首条消息，以便 Codex 保存会话');
      return run(workspace, async (request) => {
        if (!projectId) {
          const key = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
          const { project } = await request('project/create', {
            name: basename(workspace) || workspace, roots: [{ path: workspace }],
            idempotencyKey: 'synapse-' + createHash('sha256').update(key).digest('hex')
          });
          projectId = project.id;
        }
        const { thread } = await request('thread/start', {
          cwd: workspace, ephemeral: false, ...permissions,
          projectId, ...(selectedModel ? { model: selectedModel } : {})
        });
        if (name) await request('thread/name/set', { threadId: thread.id, name });
        return submit(request, thread.id, prompt, selectedModel);
      });
    },
    async send(workspace, threadId, prompt, selectedModel = model) {
      if (sending.has(threadId)) throw new Error('已有消息正在发送');
      sending.add(threadId);
      try {
        return await run(workspace, async (request) => {
          await request('thread/resume', { threadId, ...permissions, excludeTurns: true });
          return submit(request, threadId, prompt, selectedModel);
        });
      } finally {
        sending.delete(threadId);
      }
    },
    project(workspace, name) {
      return run(workspace, async (request) => {
        const key = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
        const result = await request('project/create', {
          name: name || basename(workspace) || workspace,
          roots: [{ path: workspace }],
          idempotencyKey: 'synapse-project-' + createHash('sha256').update(key + ':' + (name || '')).digest('hex')
        });
        return { id: result.project.id, name: result.project.name, roots: result.project.roots };
      });
    },
    fork(workspace, threadId, turnId) {
      return run(workspace, async (request) => {
        const { thread } = await request('thread/fork', {
          threadId, lastTurnId: turnId, ephemeral: false, excludeTurns: true, ...permissions
        });
        return { id: thread.id };
      });
    },
    archive(workspace, threadId, archived) {
      return run(workspace, async (request) => {
        await request(archived ? 'thread/archive' : 'thread/unarchive', { threadId });
        return { id: threadId };
      });
    },
    async close() {
      stopping = true;
      await Promise.all([...opened].map((rpc) => rpc.close()));
    }
  };
}
