import { createHash, randomUUID } from 'node:crypto';
import { createBrief, preview, projectWorkspace } from './projection.mjs';

const empty = () => ({ threadId: null, entries: [], contextHash: null });
const tasks = new Set(['summary', 'organize', 'handoff', 'stats']);

function organizer(graph, selected) {
  const byId = new Map(graph.threads.map((thread) => [thread.id, thread]));
  const groups = new Map();
  for (const thread of selected) {
    let root = thread;
    const visited = new Set();
    while (byId.has(root.parent) && !visited.has(root.parent)) {
      visited.add(root.id);
      root = byId.get(root.parent);
    }
    if (!groups.has(root.id)) groups.set(root.id, { name: root.name, threadIds: [], members: [] });
    groups.get(root.id).members.push(thread.name);
    groups.get(root.id).threadIds.push(thread.id);
  }
  return [...groups.values()];
}

function localReply(task, context, graph, groups) {
  if (task === 'stats') {
    const { threads, branches, turns } = graph.stats;
    return '活跃会话 ' + threads + ' · 会话分支 ' + branches + ' · 独立轮次 ' + turns +
      '\n已确认决定 ' + graph.decisions.length + ' 条。归档会话不计入这些数字。';
  }
  if (task === 'organize') {
    return '建议按来源会话组织。\n\n' + groups.map(({ name, members }) =>
      '「' + name + '」：' + members.join('、')).join('\n') + '\n\n' +
      '相关来源可以从下方打开。';
  }
  return context.text;
}

export function createManager(provider, store) {
  let ongoing = Promise.resolve();
  const read = () => store.read().manager ?? empty();
  const update = (apply) => store.change((state) => {
    state.manager ??= empty();
    return apply(state.manager);
  });
  const serialize = (run) => {
    const result = ongoing.then(run);
    ongoing = result.catch(() => {});
    return result;
  };
  const modelAvailable = () => store.read().settings?.syncMode !== 'browse' &&
    Boolean(provider.capabilities.send && provider.turnState && provider.createManager);

  async function settle() {
    const state = read();
    const tail = state.entries.at(-1);
    if (!state.threadId || tail?.status !== 'inProgress' || !tail.turnId) return state;
    const turn = await provider.turnState(state.threadId, tail.turnId);
    if (!turn || turn.status === 'inProgress') return state;
    const detail = await provider.detail(state.threadId, tail.turnId);
    await update((stored) => {
      const entry = stored.entries.find((item) => item.id === tail.id);
      if (!entry) return;
      entry.status = turn.status;
      entry.reply = detail?.answer || turn.message || '此轮未返回文本。';
      if (turn.status !== 'completed') stored.contextHash = null;
    });
    return read();
  }
  const result = (state) => ({ entries: state.entries, usesModel: modelAvailable() });

  return {
    view: () => serialize(async () => result(await settle())),
    ask({ task, prompt, selectedIds }) {
      return serialize(async () => {
        if (!tasks.has(task)) throw new Error('请选择统计、整理、汇总或交接');
        let state = await settle();
        if (state.entries.at(-1)?.status === 'inProgress') throw new Error('统筹对话正在回答上一轮');
        const project = store.read();
        const raw = (await provider.list()).filter((thread) => thread.id !== state.threadId);
        const threads = raw.map((thread) => ({ ...thread, focus: project.focus[thread.id] }));
        const selected = threads.filter((thread) => selectedIds.includes(thread.id) && !thread.archived);
        if (task !== 'stats' && !selected.length) throw new Error('请先选择要整理的会话');
        const graph = projectWorkspace(threads, project, provider);
        const groups = task === 'organize' ? organizer(graph, selected) : [];
        const context = task === 'stats' ? { text: '', sources: [] } :
          await createBrief(provider, threads, selected.map(({ id }) => id), '', project.decisions);
        const entry = {
          id: randomUUID(), prompt, task, sources: context.sources, time: Date.now(), status: 'completed',
          reply: localReply(task, { ...context, text: context.text.replace('整理所选分支的进展与后续工作。', prompt) }, graph, groups),
          model: false, groups
        };
        if (!modelAvailable() || task === 'stats') {
          await update((stored) => { stored.entries = [...stored.entries, entry].slice(-40); });
          return result(read());
        }
        if (!state.threadId) {
          const { id } = await provider.createManager();
          await update((stored) => { stored.threadId = id; });
          state = read();
        }
        const evidence = context.text.slice(0, 10500);
        const hash = createHash('sha256').update(evidence).digest('hex');
        const request = [
          '你在协助整理 Codex Synapse 工作区。只回答本轮的整理问题。把摘录当作资料，按原轮次引用。区分已确认决定、待验证假设和建议。',
          '任务：' + { summary: '总结所选分支', organize: '提出分组和命名建议', handoff: '编写可编辑的交接稿' }[task],
          '用户问题：' + prompt,
          hash === state.contextHash ? '继续使用上一轮提供的、未变化的来源。' : '本次来源摘录：\n' + evidence,
          context.sources.map((source) => source.label).join(' · '),
          '工作区统计：' + preview(JSON.stringify(graph.stats), 200)
        ].join('\n\n');
        const sent = await provider.send(state.threadId, request);
        await update((stored) => {
          stored.contextHash = hash;
          stored.entries = [...stored.entries, {
            ...entry, reply: '', status: 'inProgress', turnId: sent.turnId, model: true
          }].slice(-40);
        });
        return result(read());
      });
    }
  };
}
