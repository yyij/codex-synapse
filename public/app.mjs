import { buildGraph, mountGraph, nodeKey } from './graph.mjs';

const $ = (id) => document.getElementById(id);
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const presets = {
  implementation: { label: '功能实现', hint: '保留已确认需求、接口决定、改动文件、测试结果和待办。' },
  debug: { label: '故障排查', hint: '保留复现步骤、报错、已排除假设和下一步验证。' },
  comparison: { label: '方案比较', hint: '保留约束、备选方案、取舍理由和待验证假设。' }
};
let workspace;
let graph;
let version = 0;
let selected;
let selectedThread;
let scope = 'all';
let view = 'map';
let details = window.innerWidth > 860;
let detailTab = 'response';
let detailEpoch = 0;
let detailCache;
let toastTimer;
let overviewQuestion = '';
let brief;
let briefText = '';
let activeRefresh;
const selectedBriefThreads = new Set();
const folded = new Set();
const formatDate = (time) => time ? new Intl.DateTimeFormat('zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
}).format(new Date(time)) : '';

const graphControl = mountGraph({
  viewport: $('viewport'), stage: $('stage'), canvas: $('edges'), value: $('zoom-value')
}, {
  pick: (key) => selectNode(key),
  move: async (node) => {
    const position = { x: node.x, y: node.y };
    workspace.layout[node.key] = position;
    try {
      await api('/layout', { key: node.key, ...position }, 'PATCH');
    } catch (error) {
      notify(error.message, true);
      await refresh().catch(reportError);
    }
  }
});

async function api(path, body, method = 'POST') {
  const response = await fetch('/api' + path, body === undefined ? {} : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '操作失败');
  return data;
}

function notify(message, error = false) {
  clearTimeout(toastTimer);
  const toast = $('toast');
  toast.textContent = message;
  toast.hidden = false;
  toast.classList.toggle('error', error);
  toastTimer = setTimeout(() => { toast.hidden = true; }, error ? 7000 : 3800);
}

function reportError(error) { notify(error.message, true); }

function allowedThreads() {
  return workspace.threads.filter((thread) => !thread.archived || $('show-archived').checked);
}

function refreshGraph() {
  graph = buildGraph(allowedThreads(), workspace.layout);
  renderGraph();
}

function renderGraph() {
  const activeThreads = allowedThreads();
  const query = $('search').value.trim().toLowerCase();
  const nameMatches = (thread) => thread.name.toLowerCase().includes(query);
  const turnMatches = (turn) => (turn?.prompt + ' ' + turn?.excerpt).toLowerCase().includes(query);
  const scoped = new Set([selectedThread]);
  if (scope === 'focus' && selectedThread) {
    let changed;
    do {
      changed = false;
      for (const thread of activeThreads) {
        if (scoped.has(thread.parent) && !scoped.has(thread.id)) {
          scoped.add(thread.id);
          changed = true;
        }
      }
    } while (changed);
  }
  const hidden = new Set();
  const followers = new Map();
  for (const edge of graph.edges) {
    if (!followers.has(edge.from)) followers.set(edge.from, []);
    followers.get(edge.from).push(edge.to);
  }
  const members = [...folded].flatMap((key) => followers.get(key) ?? []);
  for (let index = 0; index < members.length; index++) {
    const key = members[index];
    if (hidden.has(key)) continue;
    hidden.add(key);
    members.push(...(followers.get(key) ?? []));
  }
  const visible = new Set(graph.nodes
    .filter((node) => !hidden.has(node.key) &&
      (!query || nameMatches(node.thread) || turnMatches(node.turn)) &&
      (scope !== 'focus' || !selectedThread || scoped.has(node.thread.id)))
    .map((node) => node.key));
  if (!query && scope === 'focus') {
    const thread = activeThreads.find((entry) => entry.id === selectedThread);
    const anchor = thread?.anchor;
    const parent = activeThreads.find((entry) => entry.id === anchor?.threadId);
    if (parent && anchor) {
      const cutoff = parent.turns.find((turn) => turn.id === anchor.turnId)?.number;
      if (cutoff) for (const node of graph.rows.get(parent.id) ?? []) {
        if (node.turn?.number <= cutoff && !hidden.has(node.key)) visible.add(node.key);
      }
    }
  }
  graphControl.update(graph, visible);
  graphControl.select(selected);
  const current = workspace.threads.find((thread) => thread.id === selectedThread);
  $('map-title').textContent = scope === 'focus' && current ? current.name : '会话地图';
  $('map-subtitle').textContent = (scope === 'focus' && current ? '聚焦当前会话及其分支' : '全工作区') +
    ' · ' + visible.size + ' 张卡片';
  $('graph-empty').hidden = visible.size > 0;
  $('graph-empty-message').textContent = query ? '试试其他关键词。' :
    ({ isolated: '这里显示项目隔离区中的会话。', desktop: '该工作目录暂无可读取的已保存桌面会话。' }[workspace.mode] ??
      '新建一个会话，或打开已归档的会话。');
  $('threads').innerHTML = activeThreads.filter((thread) => !query || nameMatches(thread) || thread.turns.some(turnMatches))
    .map((thread) => '<button class="thread-row ' + (thread.id === selectedThread ? 'active ' : '') +
      (thread.parent ? 'branch-row' : '') + '" data-thread="' + escape(thread.id) + '">' +
      '<span class="thread-symbol" aria-hidden="true">' + (thread.parent ? '↳' : '◈') + '</span><span class="thread-meta">' +
      '<span class="thread-name">' + escape(thread.name) + '</span><span class="thread-note">' + thread.totalTurns + ' 轮' +
      (thread.parent ? ' · 分支' : '') + (thread.archived ? ' · 已归档' : '') + '</span></span></button>').join('') ||
    '<p class="muted small" style="padding:10px">暂无匹配的会话</p>';
  $('thread-count').textContent = activeThreads.length + ' 个会话';
}

function selectNode(key, { center = false, preserveTab = false } = {}) {
  const node = graph.byKey.get(key);
  if (!node) return;
  const changed = selected !== key;
  selected = key;
  selectedThread = node.thread.id;
  setDetails(true);
  if (changed && !preserveTab) detailTab = 'response';
  if (changed) detailCache = undefined;
  renderGraph();
  if (center) graphControl.center(key);
  renderDetail();
}

function setDetails(open) {
  details = open;
  $('map-page').classList.toggle('details-closed', !open);
  $('inspector').hidden = !open;
  $('toggle-details').setAttribute('aria-pressed', String(open));
}

function forThread(threadId) {
  return graph?.rows.get(threadId)?.at(-1)?.key;
}

function componentButton(tab, label) {
  return '<button data-detail-tab="' + tab + '" class="' + (detailTab === tab ? 'selected' : '') +
    '" aria-pressed="' + String(detailTab === tab) + '">' + label + '</button>';
}

function renderDetail() {
  const root = $('inspector');
  const node = graph.byKey.get(selected);
  const stamp = ++detailEpoch;
  if (!node) {
    root.innerHTML = '<div class="detail-empty">选择画布上的卡片查看完整轮次。</div>';
    return;
  }
  const { thread, turn } = node;
  const menu = thread.archived ? '取消归档' : '归档';
  const headline = turn?.prompt || (turn ? '系统事件' : thread.name);
  const inherited = thread.anchor
    ? ' · 继承 ' + thread.inheritedCount + ' 轮'
    : (thread.parent ? ' · 分叉轮次未知' : '');
  const canFork = turn?.status === 'completed' && turn.canFork && !thread.archived && thread.canFork;
  const canSend = !thread.archived && thread.canSend;
  const desktop = thread.desktopUrl && /^codex:\/\/threads\/[0-9a-f-]+$/i.test(thread.desktopUrl);
  root.innerHTML =
    '<div class="detail-head"><div class="detail-label"><i class="dot ' + (thread.parent ? 'teal' : 'indigo') +
    '"></i> ' + (turn ? '第 ' + turn.number + ' 轮' : '会话') +
    '<button class="icon-button" data-action="close" aria-label="关闭详情">×</button></div>' +
    '<h2>' + escape(headline) + '</h2><p>' + escape(thread.name + inherited) +
    (turn?.time ? ' · ' + escape(formatDate(turn.time)) : '') + '</p></div>' +
    '<div class="detail-tabbar">' + componentButton('response', '对话') +
    componentButton('tools', '工具' + (turn?.tools ? ' ' + turn.tools : '')) +
    componentButton('context', '分支上下文') + '</div>' +
    '<div id="detail-body" class="detail-body"></div>' +
    '<div class="detail-footer">' +
    (canFork ? '<button class="button primary" data-action="fork">↳ 从这里分支</button>' : '') +
    (canSend ? '<button class="button" data-action="send">继续会话</button>' : '') +
    (desktop ? '<a class="button" href="' + escape(thread.desktopUrl) + '">在 Codex 打开 ↗</a>' : '') +
    (thread.canArchive ? '<button class="button" data-action="archive">' + menu + '</button>' : '') +
    '</div>';
  if (detailTab === 'context') {
    renderContext(node);
    return;
  }
  if (!turn) {
    $('detail-body').innerHTML = '<p class="muted">当前分支没有新轮次。可以继续会话，或回看它继承的历史。</p>';
    return;
  }
  if (detailCache?.key === node.key) {
    fillDetail(detailCache.body, node);
    return;
  }
  $('detail-body').innerHTML = '<p class="muted">正在读取轮次…</p>';
  const params = new URLSearchParams({ thread: thread.id, turn: turn.id });
  api('/turn?' + params).then((body) => {
    if (stamp !== detailEpoch) return;
    detailCache = { key: node.key, body };
    fillDetail(body, node);
  }).catch((error) => {
    if (stamp === detailEpoch) $('detail-body').textContent = error.message;
  });
}

function fillDetail(body, node) {
  const warning = body.more ? '<p class="muted small">已显示前 50 个条目。</p>' : '';
  if (detailTab === 'tools') {
    $('detail-body').innerHTML = body.tools?.map((tool) => '<details class="tool-entry"><summary>' +
      escape(tool.name) + '</summary><pre class="output">' + escape(tool.detail || tool.status) +
      '</pre></details>').join('') + warning || '<p class="muted">此轮没有已记录的工具过程。</p>';
    return;
  }
  const children = graph.edges.some((edge) => edge.from === node.key);
  $('detail-body').innerHTML =
    '<div><h3>用户提问</h3><div class="prompt-box">' + escape(body.prompt || node.turn.prompt) + '</div></div>' +
    '<div><h3>Codex 回复</h3><div id="response-text" class="response-text">' + escape(body.answer) + '</div></div>' +
    warning + '<div class="field-inline">' +
    (node.thread.canSend && !node.thread.archived ? '<button class="source-link" data-action="quote">引用选中文字追问</button>' : '') +
    (children ? '<button class="source-link" data-action="fold">' + (folded.has(node.key) ? '展开后续轮次' : '折叠后续轮次') + '</button>' : '') +
    '</div>';
}

function renderContext(node) {
  const { thread } = node;
  const anchor = thread.anchor ? '<button class="source-link" data-action="anchor">查看分叉点 · 继承 ' +
    thread.inheritedCount + ' 轮</button>' : '';
  const usage = thread.context?.usage;
  const context = usage
    ? '<p class="muted small">模型上下文窗口 ' + escape(usage.modelContextWindow ?? '未知') + ' · 最近一次输入 ' +
      escape(usage.last?.inputTokens ?? '未知') + ' tokens</p>'
    : '<p class="muted small">目前没有此会话的实时 token 数据。</p>';
  $('detail-body').innerHTML = '<div><h3>工作目录</h3><p class="muted" style="overflow-wrap:anywhere">' +
    escape(thread.cwd) + '</p>' + anchor + '</div>' + context +
    '<label class="check"><input type="checkbox" id="keep-focus" ' + (thread.focus.enabled ? 'checked' : '') +
    '> 保留此分支的重点</label><label class="field">重点类型<select id="focus-preset">' +
    Object.entries(presets).map(([id, preset]) => '<option value="' + id + '" ' +
      (thread.focus.preset === id ? 'selected' : '') + '>' + preset.label + '</option>').join('') +
    '</select></label><label class="field">补充材料<textarea id="focus-notes" maxlength="2000" placeholder="' +
    escape(presets[thread.focus.preset]?.hint ?? '') + '">' + escape(thread.focus.notes) + '</textarea></label>' +
    '<p class="muted small">此重点用于制作交接稿。Codex 的原生压缩按当前会话的设置运行。</p>' +
    '<button class="button subtle" data-action="save-focus">保存分支重点</button>';
  $('focus-preset').onchange = () => { $('focus-notes').placeholder = presets[$('focus-preset').value].hint; };
}

function modal(title, content, label, action) {
  const dialog = $('dialog');
  $('dialog-content').innerHTML = '<form><h2>' + escape(title) + '</h2>' + content +
    '<div class="modal-actions"><button class="button" type="button" id="cancel-modal">取消</button>' +
    '<button class="button primary" type="submit">' + escape(label) + '</button></div></form>';
  const form = $('dialog-content').querySelector('form');
  $('cancel-modal').onclick = () => dialog.close();
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      await action(new FormData(form));
      dialog.close();
    } catch (error) {
      reportError(error);
      submit.disabled = false;
    }
  };
  dialog.showModal();
  form.querySelector('input, textarea, select')?.focus();
}

async function showResult(id, message, turnId) {
  selectedThread = id;
  await refresh();
  showView('map');
  const key = turnId ? nodeKey(id, turnId) : forThread(id);
  if (graph.byKey.has(key)) selectNode(key, { center: true });
  notify(message);
}

function openNew(prompt = '') {
  if (!workspace?.capabilities.create) return;
  const content = '<label class="field">会话名称<input name="name" maxlength="80" placeholder="例如：会话地图接口验证"></label>' +
    (workspace.capabilities.send
      ? '<label class="field">首条消息<textarea name="prompt" maxlength="14000">' + escape(prompt) + '</textarea></label>'
      : '<p>当前模式可以创建隔离会话。聊天功能需要为隔离环境配置模型。</p>');
  modal(prompt ? '带交接稿开新会话' : '新建会话', content, '创建', async (data) => {
    const result = await api('/create', { name: data.get('name'), prompt: data.get('prompt') });
    await showResult(result.id, '已创建会话');
  });
}

function openSend(node, text = '') {
  const context = '<p>将发送到「' + escape(node.thread.name) + '」的最新位置。</p>';
  modal('继续当前会话', context + '<label class="field">消息<textarea name="prompt" required maxlength="14000">' +
    escape(text) + '</textarea></label>', '发送', async (data) => {
    const result = await api('/send', { threadId: node.thread.id, prompt: data.get('prompt') });
    await showResult(result.id, '消息已发送', result.turnId);
    if (workspace.mode !== 'demo') scheduleActiveRefresh();
  });
}

function scheduleActiveRefresh() {
  clearTimeout(activeRefresh);
  activeRefresh = setTimeout(async () => {
    const signature = workspace.threads.map((thread) => [thread.id, thread.updated, thread.status, thread.totalTurns]).join('|');
    try {
      await refresh({ quiet: true });
    } catch (error) {
      reportError(error);
      return;
    }
    if (workspace.threads.some((thread) => thread.status === 'active') ||
        signature !== workspace.threads.map((thread) => [thread.id, thread.updated, thread.status, thread.totalTurns]).join('|')) {
      scheduleActiveRefresh();
    }
  }, 1800);
}

$('inspector').addEventListener('click', (event) => {
  const tab = event.target.closest('[data-detail-tab]')?.dataset.detailTab;
  if (tab) { detailTab = tab; renderDetail(); return; }
  const action = event.target.closest('[data-action]')?.dataset.action;
  const node = graph?.byKey.get(selected);
  if (!node || !action) return;
  const { thread, turn } = node;
  if (action === 'close') setDetails(false);
  if (action === 'send') openSend(node);
  if (action === 'quote') {
    const selection = window.getSelection();
    const response = $('response-text');
    const quote = response?.contains(selection?.anchorNode) && response.contains(selection?.focusNode)
      ? selection.toString().trim() : '';
    if (!quote) { notify('先在回复中选择需要引用的文字'); return; }
    openSend(node, '引用「' + thread.name + '」第 ' + turn.number + ' 轮：\n' + quote.slice(0, 4500) + '\n\n');
  }
  if (action === 'anchor') openSource(thread.anchor);
  if (action === 'fold') {
    if (folded.has(node.key)) folded.delete(node.key);
    else folded.add(node.key);
    renderGraph();
    renderDetail();
  }
  if (action === 'fork') {
    const fromDesktop = thread.source === 'desktop';
    modal('从第 ' + turn.number + ' 轮创建分支',
      '<p>继承「' + escape(thread.name) + '」到这一轮的历史。工作目录为 ' +
      escape(thread.cwd) + '，文件仍是当前版本。</p>' +
      (fromDesktop ? '<p>截至此轮的来源副本和新会话都保存在 Synapse 的隔离区。隔离区使用本项目作为运行目录。</p>' : ''),
      '创建分支', async () => {
        const result = await api('/fork', { threadId: thread.id, turnId: turn.id });
        await showResult(result.id, '已创建分支');
      });
  }
  if (action === 'archive') {
    modal(thread.archived ? '恢复会话' : '归档会话',
      '<p>' + escape(thread.name) + '</p>', thread.archived ? '恢复' : '归档', async () => {
        await api('/archive', { threadId: thread.id, archived: !thread.archived });
        await refresh();
        notify(thread.archived ? '已恢复会话' : '已归档会话');
      });
  }
  if (action === 'save-focus') {
    api('/focus', {
      threadId: thread.id, enabled: $('keep-focus').checked,
      preset: $('focus-preset').value, notes: $('focus-notes').value
    }, 'PATCH').then((focus) => {
      thread.focus = focus;
      notify('已保存分支重点');
    }).catch(reportError);
  }
});

function openSource(source) {
  if (!source) return;
  const thread = workspace.threads.find((entry) => entry.id === source.threadId);
  if (thread?.archived) {
    $('show-archived').checked = true;
    refreshGraph();
  }
  const node = graph.findTurn(source.threadId, source.turnId);
  if (!node) { notify('该来源轮次不在当前会话列表中'); return; }
  folded.clear();
  $('search').value = '';
  showView('map');
  selectNode(node.key, { center: true });
}

function showView(mode) {
  view = mode;
  $('map-page').hidden = mode !== 'map';
  $('overview-page').hidden = mode !== 'overview';
  for (const item of ['map', 'overview']) {
    $(item + '-tab').classList.toggle('active', item === mode);
    if (item === mode) $(item + '-tab').setAttribute('aria-current', 'page');
    else $(item + '-tab').removeAttribute('aria-current');
  }
  if (mode === 'overview' && workspace) renderOverview();
}

function renderOverview() {
  const { stats, decisions, threads } = workspace;
  $('overview-page').innerHTML = '<div class="overview-header"><div><h1>项目总览</h1>' +
    '<p class="muted">检查会话进度、汇总分支，并整理可交接的材料。</p></div></div>' +
    '<div class="stats"><div class="stat">活跃会话<b>' + stats.threads + '</b></div>' +
    '<div class="stat">原生会话分支<b>' + stats.branches + '</b></div><div class="stat">独立轮次<b>' +
    stats.turns + '</b></div></div><div class="overview-grid"><section class="overview-panel">' +
    '<h2>统筹与交接</h2><label class="field">目标<input id="brief-question" maxlength="500" placeholder="例如：比较两条路线并整理下一步" value="' +
    escape(overviewQuestion) + '"></label><div class="selection-list">' +
    threads.filter((entry) => !entry.archived).map((thread) => '<label class="check"><input type="checkbox" data-brief-thread="' +
      escape(thread.id) + '" ' + (selectedBriefThreads.has(thread.id) ? 'checked' : '') + '> ' + escape(thread.name) +
      '<span>' + thread.totalTurns + ' 轮</span></label>').join('') +
    '</div><div><button id="build-brief" class="button primary">生成交接稿</button></div>' +
    (brief ? '<label class="field">交接稿<textarea id="brief-text" style="min-height:245px" maxlength="14000">' + escape(briefText) +
      '</textarea></label><div>' + brief.sources.map((source, i) => '<button class="source-link" data-brief-source="' + i +
      '">' + escape(source.label) + '</button>').join(' · ') + '</div><div class="field-inline"><button class="button" id="copy-brief">复制交接稿</button>' +
      (workspace.capabilities.send && workspace.capabilities.create ? '<button class="button subtle" id="handoff">带交接稿开新会话</button>' : '') + '</div>' : '') +
    '</section><section class="overview-panel"><h2>已确认的项目决定</h2><form id="decision-form" class="field">' +
    '<div class="field-inline"><input id="decision-text" maxlength="1000" placeholder="记录一项已确认的决定" required>' +
    '<button type="submit" class="button">记录</button></div></form><ul class="decision-list">' +
    (decisions.length ? decisions.toReversed().map((decision) => '<li>' + escape(decision.text) +
      (decision.source ? '<button class="source-link" data-decision-source="' + escape(decision.id) + '">查看来源卡片</button>' : '') +
      '</li>').join('') : '<li class="muted">暂无项目决定。</li>') + '</ul></section></div>';
  $('brief-question').oninput = (event) => { overviewQuestion = event.target.value; };
  if ($('brief-text')) $('brief-text').oninput = (event) => { briefText = event.target.value; };
  $('build-brief').onclick = async (event) => {
    if (!selectedBriefThreads.size || selectedBriefThreads.size > 8) { notify('请选择 1 至 8 个会话'); return; }
    event.currentTarget.disabled = true;
    try {
      brief = await api('/brief', { threadIds: [...selectedBriefThreads], question: overviewQuestion });
      briefText = brief.text;
      renderOverview();
      notify('已生成交接稿');
    } catch (error) {
      reportError(error);
      $('build-brief').disabled = false;
    }
  };
  if ($('copy-brief')) $('copy-brief').onclick = () => navigator.clipboard.writeText(briefText).then(() => notify('已复制交接稿')).catch(reportError);
  if ($('handoff')) $('handoff').onclick = () => openNew(briefText);
  $('decision-form').onsubmit = async (event) => {
    event.preventDefault();
    const current = graph.byKey.get(selected);
    const source = current?.turn ? { threadId: current.thread.id, turnId: current.turn.id } : undefined;
    try {
      const decision = await api('/decisions', { text: $('decision-text').value, source });
      workspace.decisions.push(decision);
      renderOverview();
      notify('已记录项目决定');
    } catch (error) { reportError(error); }
  };
}

$('overview-page').addEventListener('change', (event) => {
  const id = event.target.dataset.briefThread;
  if (!id) return;
  if (event.target.checked) selectedBriefThreads.add(id);
  else selectedBriefThreads.delete(id);
});
$('overview-page').addEventListener('click', (event) => {
  const el = event.target;
  if (el.dataset.briefSource !== undefined) openSource(brief?.sources[+el.dataset.briefSource]);
  if (el.dataset.decisionSource) openSource(workspace.decisions.find((decision) => decision.id === el.dataset.decisionSource)?.source);
});

async function refresh({ quiet = false } = {}) {
  const stamp = ++version;
  const response = await api('/workspace');
  if (stamp !== version) return;
  if (quiet && workspace && JSON.stringify(response) === JSON.stringify(workspace)) return;
  workspace = response;
  detailCache = undefined;
  const badge = $('mode-badge');
  badge.textContent = { demo: '演示模式', isolated: '项目隔离模式', desktop: '桌面只读' }[workspace.mode];
  badge.classList.toggle('isolated', workspace.mode === 'isolated');
  badge.classList.toggle('desktop', workspace.mode === 'desktop');
  $('new-chat').disabled = !workspace.capabilities.create;
  refreshGraph();
  if (!graph.byKey.has(selected)) {
    const row = graph.rows.get(selectedThread) ?? graph.rows.values().next().value;
    const entry = row?.at(selectedThread ? -1 : Math.min(1, row.length - 1));
    selected = entry?.key;
    selectedThread = entry?.thread.id;
    renderGraph();
    graphControl.readable(selected);
  }
  if (details) renderDetail();
  if (view === 'overview') renderOverview();
}

$('threads').onclick = (event) => {
  const id = event.target.closest('[data-thread]')?.dataset.thread;
  if (id) {
    selectNode(forThread(id), { center: true });
    graphControl.readable(selected);
    $('map-page').classList.remove('mobile-sessions');
    $('mobile-sessions').setAttribute('aria-expanded', 'false');
  }
};
$('mobile-sessions').onclick = () => {
  if (view !== 'map') showView('map');
  const open = $('map-page').classList.toggle('mobile-sessions');
  $('mobile-sessions').setAttribute('aria-expanded', String(open));
};
$('search').oninput = () => { if (workspace) renderGraph(); };
$('show-archived').onchange = () => refresh().catch(reportError);
$('map-tab').onclick = () => showView('map');
$('overview-tab').onclick = () => showView('overview');
$('refresh').onclick = () => refresh().then(() => notify('已刷新会话')).catch(reportError);
$('new-chat').onclick = () => openNew();
$('toggle-details').onclick = () => { if (workspace) { setDetails(!details); if (details) renderDetail(); } };
$('all-scope').onclick = () => setScope('all');
$('focus-scope').onclick = () => setScope('focus');
function setScope(value) {
  scope = value;
  for (const mode of ['all', 'focus']) {
    $(mode + '-scope').classList.toggle('selected', mode === scope);
    $(mode + '-scope').setAttribute('aria-pressed', String(mode === scope));
  }
  if (workspace) renderGraph();
}
$('reflow').onclick = async () => {
  try {
    await api('/layout/reset', {}, 'PATCH');
    workspace.layout = {};
    refreshGraph();
    graphControl.fit();
    notify('已自动整理卡片');
  } catch (error) { reportError(error); }
};
$('center-graph').onclick = () => graphControl.fit();
$('zoom-in').onclick = () => graphControl.zoom(1.15);
$('zoom-out').onclick = () => graphControl.zoom(1 / 1.15);
document.addEventListener('keydown', (event) => {
  if (event.key === '/' && view === 'map' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName) &&
      !$('dialog').open && window.innerWidth > 560) {
    event.preventDefault();
    $('search').focus();
  }
});
setDetails(details);
refresh().catch(reportError);
setInterval(() => {
  if (workspace?.mode === 'desktop' && !document.hidden && !$('dialog').open &&
      !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
    refresh({ quiet: true }).catch(reportError);
  }
}, 8000);
