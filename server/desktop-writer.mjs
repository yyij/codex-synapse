import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { connectCodex, controlTurn, modelCatalog } from './codex.mjs';
import { projectDirectory } from './store.mjs';

export async function createDesktopWriter(root, { home, executable, model, socket }) {
  const temp = await projectDirectory(root, '.runtime/desktop-writer');
  const opened = new Set();
  const sending = new Set();
  const active = new Map();
  const observing = new Set();
  const candidate = join(home, 'app-server-control', 'app-server-control.sock');
  const explicitSocket = Boolean(socket);
  socket ??= await access(candidate).then(() => candidate, () => undefined);
  let shared = false;
  let stopping = false;
  const permissions = { approvalPolicy: 'never', sandbox: 'read-only' };

  async function run(workspace, operation, requireShared = false) {
    if (stopping) throw new Error('Synapse 正在退出');
    if (requireShared && !socket) {
      throw Object.assign(new Error('共享会话连接不可用。请在 Codex 中打开操作。'), { code: 'THREAD_BUSY' });
    }
    const completed = new Set();
    const replies = new Map();
    let awaited;
    let finish;
    const terminal = new Promise((resolve) => { finish = resolve; });
    const connection = {
      root: workspace, home, temp, executable, nativeDesktop: true, experimental: true,
      onEvent(method, payload) {
        if (method === 'item/agentMessage/delta') {
          const key = payload.threadId + ':' + payload.turnId;
          replies.set(key, ((replies.get(key) ?? '') + payload.delta).slice(0, 120000));
        }
        if (method !== 'turn/completed') return;
        const key = payload.threadId + ':' + payload.turn.id;
        if (awaited === key) finish();
        else if (!awaited) completed.add(key);
      }
    };
    const rpc = await (socket ? connectCodex({ ...connection, socket }).then((rpc) => {
      shared = true;
      return rpc;
    }).catch((error) => {
      shared = false;
      if (!explicitSocket && !requireShared) {
        socket = undefined;
        return connectCodex(connection);
      }
      throw new Error('共享 Codex 连接不可用：' + error.message);
    }) : connectCodex(connection));
    opened.add(rpc);
    const release = async () => {
      try { await rpc.close(); }
      finally { opened.delete(rpc); }
    };
    try {
      if (stopping) throw new Error('Synapse 正在退出');
      const result = await operation(rpc.request);
      if (result.keepAlive) {
        awaited = result.id + ':' + result.turnId;
        if (completed.has(awaited)) finish();
        const operation = { rpc, turnId: result.turnId, get answer() { return replies.get(awaited) ?? ''; } };
        active.set(result.id, operation);
        operation.finished = Promise.race([terminal, rpc.closed]).then(release).finally(() => {
          if (active.get(result.id) === operation) active.delete(result.id);
        });
        operation.finished.catch(console.error);
      } else {
        await release();
      }
      const { keepAlive, ...response } = result;
      return response;
    } catch (error) {
      await release();
      if (/already has an active writer|thread.store conflict/i.test(error.message)) {
        throw Object.assign(new Error('该会话正在由 Codex 使用。请在 Codex 中打开继续。'), { code: 'THREAD_BUSY' });
      }
      throw error;
    }
  }

  const submit = async (request, threadId, prompt, selectedModel, effort) => {
    const { turn } = await request('turn/start', {
      threadId, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' },
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(effort ? { effort } : {}),
      input: [{ type: 'text', text: prompt, text_elements: [] }]
    });
    return { id: threadId, turnId: turn.id, keepAlive: true };
  };

  return {
    get shared() { return shared; },
    active(threadId) { return active.get(threadId); },
    async models(workspace) {
      const { models } = await run(workspace, async (request) => ({ models: await modelCatalog({ request }) }));
      return models;
    },
    async observe(workspace, threadId, turnId) {
      if (!socket || active.has(threadId) || observing.has(threadId)) return;
      observing.add(threadId);
      try {
        await run(workspace, async (request) => {
          // Rejoin an already loaded turn on the shared server. Never load an old rollout just to observe.
          const { thread } = await request('thread/read', { threadId });
          if (thread.status?.type !== 'active') return {};
          const result = await request('thread/resume', {
            threadId, excludeTurns: true, initialTurnsPage: { limit: 1, itemsView: 'notLoaded' }
          });
          const latest = result.initialTurnsPage?.data?.[0];
          return latest?.id === turnId && latest.status === 'inProgress' ? { id: threadId, turnId, keepAlive: true } : {};
        }, true);
      } finally { observing.delete(threadId); }
    },
    create(workspace, projectId, name, prompt, selectedModel = model, effort) {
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
        return submit(request, thread.id, prompt, selectedModel, effort);
      });
    },
    async send(workspace, threadId, prompt, selectedModel = model, effort) {
      if (sending.has(threadId)) throw new Error('已有消息正在发送');
      sending.add(threadId);
      try {
        if (active.has(threadId)) throw Object.assign(new Error('此轮正在运行。可以补充消息，或停止生成后继续。'), { code: 'THREAD_BUSY' });
        return await run(workspace, async (request) => {
          const { thread } = await request('thread/resume', { threadId, ...permissions, excludeTurns: true });
          if (thread.status?.type === 'active') throw Object.assign(new Error('此轮正在运行。请先刷新会话。'), { code: 'THREAD_BUSY' });
          return submit(request, threadId, prompt, selectedModel, effort);
        });
      } finally {
        sending.delete(threadId);
      }
    },
    async control(workspace, action, threadId, turnId, prompt) {
      const current = active.get(threadId);
      if (action === 'delete') {
        if (current) throw new Error('请先停止生成，等本轮结束后再删除会话');
        return run(workspace, (request) => controlTurn(request, action, threadId));
      }
      if (current?.turnId === turnId) return controlTurn(current.rpc.request, action, threadId, turnId, prompt);
      if (!socket) throw Object.assign(new Error('此轮由另一 Codex 进程处理。请在 Codex 中打开操作。'), { code: 'THREAD_BUSY' });
      return run(workspace, async (request) => {
        await request('thread/resume', { threadId, excludeTurns: true });
        return controlTurn(request, action, threadId, turnId, prompt);
      }, true);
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
