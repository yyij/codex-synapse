const collapse = (text) => String(text ?? '').replace(/\s+/gu, ' ').trim();
const focusHints = {
  implementation: ['功能实现', /需求|接口|实现|测试|待办|代码|file|test/i],
  debug: ['故障排查', /复现|报错|错误|日志|已排除|回归|error|repro|log/i],
  comparison: ['方案比较', /方案|理由|约束|优势|代价|备选|tradeoff|option/i]
};
export const defaultShortcuts = ['继续分析', '验证这个假设', '列出下一步'];
export const preview = (text, limit) => {
  const normalized = collapse(text);
  return normalized.length > limit ? normalized.slice(0, limit - 1) + '…' : normalized;
};

export function projectWorkspace(threads, state, provider) {
  const writable = state.settings?.syncMode !== 'browse';
  const capabilities = { ...provider.capabilities };
  for (const key of ['create', 'send', 'fork', 'archive', 'nativeWrites', 'projectCreate']) {
    if (!writable && key in capabilities) capabilities[key] = false;
  }
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  function getAnchor(thread) {
    const anchor = state.anchors[thread.id] ?? thread.anchor;
    if (!anchor) return null;
    const parent = byId.get(anchor.threadId);
    const cutoff = parent?.turns.findIndex((turn) => turn.id === anchor.turnId || turn.nativeIds?.includes(anchor.turnId)) ?? -1;
    return cutoff >= 0 ? { ...anchor, turnId: parent.turns[cutoff].id, inheritedCount: cutoff + 1 } : null;
  }
  const projected = threads.map((thread) => {
    const anchor = getAnchor(thread);
    const inheritedCount = anchor?.inheritedCount ?? 0;
    return {
      id: thread.id, name: thread.name, cwd: thread.cwd, updated: thread.updated,
      model: thread.model ?? null, reasoningEffort: thread.reasoningEffort ?? null,
      source: thread.source, kind: thread.kind ?? (thread.parent ? 'branch' : 'root'), archived: Boolean(thread.archived),
      canFork: (thread.canFork ?? capabilities.fork) && capabilities.fork,
      canSend: (thread.canSend ?? capabilities.send) && capabilities.send,
      canArchive: (thread.canArchive ?? capabilities.archive) && capabilities.archive,
      canDelete: writable && Boolean(thread.canDelete ?? provider.control),
      activeTurnId: thread.activeTurnId ?? (thread.status === 'active' ? thread.turns.at(-1)?.id : null),
      canControl: writable && Boolean(thread.canControl ?? provider.control),
      status: thread.status ?? 'idle', parent: anchor?.threadId ?? thread.parent ?? null,
      anchor, inheritedCount, totalTurns: thread.turns.length, context: thread.context ?? null,
      focus: state.focus[thread.id] ?? { enabled: false, preset: 'implementation', notes: '' },
      cardMeta: state.cardMeta?.[thread.id + ':home'] ?? {},
      ...(thread.desktopUrl ? { desktopUrl: thread.desktopUrl } : {}),
      turns: thread.turns.slice(inheritedCount).map((turn, index) => ({
        id: turn.id, ...(turn.nativeIds?.length > 1 ? { nativeIds: turn.nativeIds } : {}),
        number: inheritedCount + index + 1, status: turn.status, time: turn.time,
        prompt: preview(turn.prompt, 104), excerpt: preview(turn.answer, 126), supplements: turn.supplements ?? 0,
        tools: turn.tools?.length ?? 0, compacted: Boolean(turn.compacted), canFork: turn.canFork !== false,
        ...(turn.liveLength ? { liveLength: turn.liveLength } : {}),
        cardMeta: state.cardMeta?.[thread.id + ':' + turn.id] ?? {}
      }))
    };
  });
  const active = projected.filter((thread) => !thread.archived);
  return {
    mode: provider.mode,
    capabilities,
    threads: projected, layout: state.layout, preferences: state.preferences,
    decisions: state.decisions, groups: state.groups ?? [], shortcuts: state.shortcuts ?? defaultShortcuts, mapSettings: state.mapSettings ?? {},
    cardMeta: state.cardMeta ?? {},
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
    const ended = session.turns.filter((turn) => turn.status === 'completed' && turn.prompt);
    const last = ended.at(-1) ?? session.turns.at(-1);
    lines.push('', '## ' + session.name);
    if (!last) {
      lines.push('会话还没有对话轮次。');
      continue;
    }
    const focus = session.focus;
    const preset = focus?.enabled ? focusHints[focus.preset] : null;
    if (preset) lines.push('保留重点：' + preset[0]);
    if (focus?.enabled && focus.notes) lines.push('补充重点：' + preview(focus.notes, 500));
    const highlighted = preset
      ? ended.slice(-16, -1).findLast((turn) => preset[1].test(turn.prompt + ' ' + turn.answer))
      : undefined;
    for (const turn of highlighted ? [highlighted, last] : [last]) {
      const detail = await provider.detail(session.id, turn.id);
      const number = session.turns.indexOf(turn) + 1;
      const label = session.name + ' · 第 ' + number + ' 轮';
      lines.push('问题：' + preview(turn.prompt, 130), '结果摘录：' + preview(detail?.answer || turn.answer, highlighted ? 250 : 420));
      lines.push('来源：' + label);
      sources.push({ threadId: session.id, turnId: turn.id, label });
    }
  }
  if (decisions.length) {
    lines.push('', '## 项目记录');
    for (const decision of decisions.slice(-6)) lines.push('- ' + preview(decision.text, 300));
  }
  lines.push('', '## 下一步', '核对来源和当前工作目录，保留仍然适用的决定。');
  return { text: lines.join('\n'), sources };
}
