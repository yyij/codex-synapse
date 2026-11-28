const collapse = (text) => String(text ?? '').replace(/\s+/gu, ' ').trim();
export const preview = (text, limit) => {
  const normalized = collapse(text);
  return normalized.length > limit ? normalized.slice(0, limit - 1) + '…' : normalized;
};

export function projectWorkspace(threads, state, provider) {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  function getAnchor(thread) {
    const anchor = state.anchors[thread.id] ?? thread.anchor;
    if (!anchor) return null;
    const parent = byId.get(anchor.threadId);
    const cutoff = parent?.turns.findIndex((turn) => turn.id === anchor.turnId) ?? -1;
    return cutoff >= 0 ? { ...anchor, inheritedCount: cutoff + 1 } : null;
  }
  const projected = threads.map((thread) => {
    const anchor = getAnchor(thread);
    const inheritedCount = anchor?.inheritedCount ?? 0;
    return {
      id: thread.id, name: thread.name, cwd: thread.cwd, updated: thread.updated,
      source: thread.source, archived: Boolean(thread.archived), canFork: thread.canFork ?? provider.capabilities.fork,
      canSend: thread.canSend ?? provider.capabilities.send, canArchive: thread.canArchive ?? provider.capabilities.archive,
      status: thread.status ?? 'idle', parent: anchor?.threadId ?? thread.parent ?? null,
      anchor, inheritedCount, totalTurns: thread.turns.length, context: thread.context ?? null,
      focus: state.focus[thread.id] ?? { enabled: false, preset: 'implementation', notes: '' },
      ...(thread.desktopUrl ? { desktopUrl: thread.desktopUrl } : {}),
      turns: thread.turns.slice(inheritedCount).map((turn, index) => ({
        id: turn.id, number: inheritedCount + index + 1, status: turn.status, time: turn.time,
        prompt: preview(turn.prompt, 104), excerpt: preview(turn.answer, 126),
        tools: turn.tools?.length ?? 0, compacted: Boolean(turn.compacted), canFork: turn.canFork !== false
      }))
    };
  });
  const active = projected.filter((thread) => !thread.archived);
  return {
    mode: provider.mode,
    capabilities: provider.capabilities,
    threads: projected, layout: state.layout, preferences: state.preferences,
    decisions: state.decisions,
    stats: {
      threads: active.length,
      branches: active.filter((thread) => thread.parent).length,
      turns: active.reduce((sum, thread) => sum + thread.turns.length, 0)
    }
  };
}

export async function createBrief(provider, threads, selected, question, decisions) {
  const lines = ['# 分支交接', '', '## 目标', question || '整理所选分支的进展与后续工作。'];
  const sources = [];
  for (const id of selected) {
    const session = threads.find((entry) => entry.id === id);
    if (!session) continue;
    const last = session.turns.at(-1);
    lines.push('', '## ' + session.name);
    if (!last) {
      lines.push('会话还没有对话轮次。');
      continue;
    }
    const detail = await provider.detail(session.id, last.id);
    const number = session.turns.length;
    const focus = session.focus;
    if (focus?.enabled && focus.notes) lines.push('重点：' + preview(focus.notes, 500));
    lines.push('最近的问题：' + preview(last.prompt, 180), '最近的结果：' + preview(detail?.answer || last.answer, 460));
    lines.push('来源：' + session.name + ' · 第 ' + number + ' 轮');
    sources.push({ threadId: session.id, turnId: last.id, label: session.name + ' · 第 ' + number + ' 轮' });
  }
  if (decisions.length) {
    lines.push('', '## 项目记录');
    for (const decision of decisions.slice(-6)) lines.push('- ' + preview(decision.text, 300));
  }
  lines.push('', '## 下一步', '核对来源和当前工作目录，保留仍然适用的决定。');
  return { text: lines.join('\n'), sources };
}
