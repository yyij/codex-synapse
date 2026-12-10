import { buildGraph, mountGraph, nodeKey } from './graph.mjs';
import { colorOptions, mapSettings } from './map-settings.mjs';

const $ = (id) => document.getElementById(id);
const desktopWindow = window.synapseDesktop;
const textRegion = (node) => (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)
  ?.closest('[data-selectable], input, textarea, [contenteditable="true"]');
document.addEventListener('selectstart', (event) => {
  if (!textRegion(event.target)) event.preventDefault();
});
document.addEventListener('selectionchange', () => {
  if (document.activeElement?.matches('input, textarea, [contenteditable="true"]')) return;
  const selection = window.getSelection();
  if (selection?.rangeCount && !textRegion(selection.anchorNode)?.contains(selection.focusNode)) {
    selection.removeAllRanges();
  }
});
document.addEventListener('dragstart', (event) => event.preventDefault());
document.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
      event.isComposing || event.key.toLowerCase() !== 'a') return;
  const field = event.target;
  if (field instanceof HTMLTextAreaElement ||
      (field instanceof HTMLInputElement && ['text', 'search', 'url', 'tel', 'password'].includes(field.type))) {
    event.preventDefault();
    field.select();
  }
});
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
let refreshEpoch = 0;
let selected;
let selectedThread;
let scope = 'all';
let branchOnly = false;
let view = 'map';
let details = window.innerWidth > 860;
let detailTab = 'response';
let detailEpoch = 0;
let detailCache;
let toastTimer;
let overviewQuestion = '';
let brief;
let briefText = '';
let desktopHandoff;
let activeRefresh;
let managerOpen = false;
let manager;
let managerTimer;
let managerTask = 'summary';
let managerPrompt = '';
let viewTimer;
let matchingCards = [];
let lastDesktopSync;
let desktopSyncError;
let lastDesktopCheck = 0;
let desktopRefreshing = false;
let resizingPane = false;
const paneElements = { projects: 'codex-projects', sessions: 'project-sessions', inspector: 'inspector' };
const paneProperties = { projects: '--project-size', sessions: '--session-size', inspector: '--detail-size' };
const lanes = new Map();
let panes = { projects: false, sessions: true };
const expandedProjects = new Set();
const selectedBriefThreads = new Set();
const folded = new Set();
const undo = [];
const redo = [];
let changingLayout = false;
let replaying = false;
const formatDate = (time) => time ? new Intl.DateTimeFormat('zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
}).format(new Date(time)) : '';

const graphControl = mountGraph({
  viewport: $('viewport'), stage: $('stage'), canvas: $('edges'), value: $('zoom-value'), tooltip: $('card-preview')
}, {
  pick: (key) => selectNode(key),
  cardAction: (action, node) => {
    if (action === 'continue') openSend(node);
    if (action === 'fork') openFork(node);
  },
  contextMenu: (node, x, y) => openCardMenu(node, x, y),
  locate: () => locateSelection(),
  viewChanged: (before) => {
    if (before) {
      const after = graphControl.getCamera();
      remember({ backward: () => applyCamera(before), forward: () => applyCamera(after), navigation: true }, before, after);
    }
    saveView();
  },
  preview: async (node, type) => {
    const body = detailCache?.key === node.key ? detailCache.body :
      await api('/turn?' + new URLSearchParams({ thread: node.thread.id, turn: node.turn.id }));
    return type === 'answer' ? body.answer : body.messages?.find((message) => message.role === 'user')?.text || body.prompt;
  },
  move: async (node) => {
    const from = workspace.layout[node.key] ?? null;
    const to = { x: node.x, y: node.y };
    const changes = [{ key: node.key, from, to }];
    try { await applyLayout(changes); remember(layoutAction(changes), from, to); }
    catch (error) { reportError(error); await refresh().catch(reportError); }
  }
});

function remember(change, before, after) {
  if (!workspace || replaying || JSON.stringify(before) === JSON.stringify(after)) return;
  const previous = undo.at(-1);
  const now = Date.now();
  if (change.navigation && previous?.navigation && now - previous.time < 280) {
    previous.forward = change.forward;
    previous.time = now;
  } else {
    undo.push({ ...change, time: now });
    if (undo.length > 80) undo.shift();
  }
  redo.length = 0;
}

function applyCamera(camera) {
  graphControl.restoreCamera(camera);
  saveView();
}

async function applyLayout(changes) {
  if (changingLayout) throw new Error('正在保存布局，请稍候');
  if (!changes.length) return;
  changingLayout = true;
  try {
    workspace.layout = await api('/layout/changes', { changes }, 'PATCH');
    refreshGraph();
  } finally { changingLayout = false; }
}

function layoutAction(changes) {
  return {
    backward: () => applyLayout(changes.map(({ key, from, to }) => ({ key, from: to, to: from }))),
    forward: () => applyLayout(changes)
  };
}

async function replayMap(backward) {
  if (replaying || changingLayout || graphControl.isDragging()) return;
  const [from, to] = backward ? [undo, redo] : [redo, undo];
  const step = from.at(-1);
  if (!step) { notify(backward ? '没有可撤销的地图操作' : '没有可重做的地图操作'); return; }
  replaying = true;
  try {
    await step[backward ? 'backward' : 'forward']();
    from.pop();
    to.push(step);
    notify(backward ? '已撤销地图操作' : '已重做地图操作');
  } catch (error) { reportError(error); }
  finally { replaying = false; }
}

function saveView() {
  if (!workspace) return;
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => {
    if (!workspace || view !== 'map') return;
    const state = { selected, scope, folded: [...folded], camera: graphControl.getCamera() };
    if (JSON.stringify(workspace.preferences) === JSON.stringify(state)) return;
    api('/preferences', state, 'PATCH').then((preferences) => { workspace.preferences = preferences; }).catch(reportError);
  }, 220);
}

async function api(path, body, method = 'POST') {
  const response = await fetch('/api' + path, body === undefined ? {} : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || '操作失败'), { code: data.code });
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

const effortNames = { none: '无', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '超高' };
let catalogRequest;

function modelFields(model, effort, settings = false) {
  return '<div class="model-fields" data-model-fields data-model="' + escape(model) + '" data-effort="' + escape(effort) + '">' +
    '<label class="field">' + (settings ? '默认模型' : '模型') + '<select name="model" aria-describedby="model-status">' +
    '<option value="">沿用 Codex 配置</option></select></label>' +
    '<label class="field">思考强度<select name="effort"><option value="">使用模型默认值</option></select></label>' +
    '<small class="muted" id="model-status" role="status"></small></div>';
}

function bindModelFields(root) {
  const fields = root.querySelector('[data-model-fields]');
  if (!fields) return;
  const model = fields.querySelector('[name=model]');
  const effort = fields.querySelector('[name=effort]');
  const status = fields.querySelector('#model-status');
  const preferred = fields.dataset.model;
  const selectedEffort = fields.dataset.effort;
  if (preferred) model.add(new Option(preferred + '（沿用）', preferred, true, true));
  if (selectedEffort) effort.add(new Option(effortNames[selectedEffort] ?? selectedEffort, selectedEffort, true, true));
  status.textContent = '正在读取 Codex 模型列表…';
  catalogRequest ??= api('/models').then(({ models }) => models).catch((error) => { catalogRequest = undefined; throw error; });
  catalogRequest.then((models) => {
    if (!fields.isConnected) return;
    const previous = model.value;
    model.replaceChildren(new Option('沿用 Codex 配置', ''));
    for (const entry of models) model.add(new Option(entry.label, entry.id));
    if (previous && !models.some((entry) => entry.id === previous)) model.add(new Option(previous + '（历史配置）', previous));
    model.value = previous;
    const update = (value) => {
      const chosen = models.find((entry) => entry.id === model.value) ?? (!model.value && models.find((entry) => entry.isDefault));
      const available = chosen?.efforts ?? (value && model.value === previous ? [value] : []);
      effort.replaceChildren(new Option('使用模型默认值', ''));
      for (const item of available) effort.add(new Option(effortNames[item] ?? item, item));
      effort.value = available.includes(value) ? value : '';
    };
    update(effort.value);
    model.onchange = () => update(effort.value);
    status.textContent = models.length ? '' : '当前来源沿用已有模型配置';
  }).catch(() => { status.textContent = '暂时无法读取模型列表，可沿用已有配置。'; });
}

function nativeRequest(path, body, thread) {
  return api(path, body).catch((error) => {
    if (error.code === 'THREAD_BUSY' && thread?.desktopUrl) error.codexUrl = thread.desktopUrl;
    throw error;
  });
}

function allowedThreads() {
  return workspace.threads.filter((thread) => !thread.archived || $('show-archived').checked);
}

function refreshGraph() {
  graph = buildGraph(allowedThreads(), workspace.layout, lanes);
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
      (scope !== 'focus' || !selectedThread || scoped.has(node.thread.id)) &&
      (!branchOnly || node.thread.parent))
    .map((node) => node.key));
  if (!query && scope === 'focus') {
    const thread = activeThreads.find((entry) => entry.id === selectedThread);
    const ancestors = new Set();
    for (let anchor = thread?.anchor; anchor;) {
      const point = graph.findTurn(anchor.threadId, anchor.turnId);
      if (!point || ancestors.has(point.thread.id)) break;
      ancestors.add(point.thread.id);
      for (const node of graph.rows.get(point.thread.id) ?? []) {
        if (node.turn?.number <= point.turn?.number && !hidden.has(node.key)) visible.add(node.key);
      }
      anchor = point.thread.anchor;
    }
  }
  graphControl.update(graph, visible);
  matchingCards = [...visible];
  graphControl.select(selected);
  $('locate-selection').disabled = !graph.byKey.has(selected);
  const current = workspace.threads.find((thread) => thread.id === selectedThread);
  $('map-title').textContent = scope === 'focus' && current ? current.name : '会话地图';
  $('map-subtitle').textContent = (branchOnly ? '仅显示分支会话' : scope === 'focus' && current ? '聚焦当前会话及其分支' : '全工作区') +
    ' · ' + visible.size + ' 张卡片';
  $('graph-empty').hidden = visible.size > 0;
  $('graph-empty-message').textContent = query ? '试试其他关键词。' :
    ({ isolated: '这里显示项目隔离区中的会话。', desktop: '该工作目录暂无可读取的已保存桌面会话。' }[workspace.mode] ??
      '新建一个会话，或打开已归档的会话。');
  const sidebar = activeThreads.filter((thread) =>
    (!branchOnly || thread.parent) && (!query || nameMatches(thread) || thread.turns.some(turnMatches)));
  const row = (thread) => '<button class="thread-row ' + (thread.id === selectedThread ? 'active ' : '') +
      (thread.parent ? 'branch-row' : '') + '" data-thread="' + escape(thread.id) + '">' +
      '<span class="thread-symbol" aria-hidden="true">' + (thread.parent ? '↳' : '◈') + '</span><span class="thread-meta">' +
      '<span class="thread-name">' + escape(thread.name) + '</span><span class="thread-note">' + thread.totalTurns + ' 轮' +
      (thread.parent ? ' · 分支' : '') + (thread.archived ? ' · 已归档' : '') + '</span></span></button>';
  const groupMembers = new Set();
  const groups = workspace.groups.map((group) => {
    const members = sidebar.filter((thread) => group.threadIds.includes(thread.id));
    if (!members.length) return '';
    for (const thread of members) groupMembers.add(thread.id);
    return '<section class="sidebar-group"><header><span>' + escape(group.name) +
      '</span><button class="source-link" data-remove-group="' + escape(group.id) + '">取消分组</button></header>' +
      members.map(row).join('') + '</section>';
  }).join('');
  $('threads').innerHTML = (groups + sidebar.filter((thread) => !groupMembers.has(thread.id)).map(row).join('')) ||
    '<p class="muted small" style="padding:10px">' + (query ? '暂无匹配的会话' : '暂无会话') + '</p>';
  $('thread-count').textContent = activeThreads.length + ' 个会话';
  if (desktopWindow && panes.projects) renderCatalog();
}

function sameWorkspace(a, b) {
  const key = (path) => path?.replaceAll('\\', '/').replace(/^\/\/\?\/UNC\//i, '//')
    .replace(/^\/\/\?\//, '').replace(/\/+$/, '').toLowerCase();
  return Boolean(a && b && key(a) === key(b));
}

const catalogKey = (project) => project.id ?? project.roots[0];
const currentProject = (project) => workspace.projectId
  ? project.id === workspace.projectId
  : project.id == null && project.roots.some((root) => sameWorkspace(root, workspace.workspacePath));

function renderCatalog() {
  const list = $('codex-project-list');
  if (!workspace?.desktopProjects) {
    list.innerHTML = '<button class="button subtle" type="button" data-catalog-desktop>打开本机 Codex 工作区</button>';
    return;
  }
  list.innerHTML = workspace.desktopProjects.map((project, index) => {
    const path = project.roots[0];
    const current = currentProject(project);
    const expanded = expandedProjects.has(catalogKey(project));
    return '<section class="catalog-entry"><div class="catalog-row' + (current ? ' current' : '') +
      '"><button class="catalog-expand" type="button" data-catalog-expand="' + index +
      '" aria-expanded="' + expanded + '" aria-controls="catalog-chats-' + index + '" aria-label="' +
      escape((expanded ? '折叠 ' : '展开 ') + project.name) + '">' + (expanded ? '⌄' : '›') +
      '</button><button class="catalog-project" type="button" data-catalog-project="' + index + '" title="' +
      escape(path) + '"><i class="folder-icon" aria-hidden="true"></i><strong>' + escape(project.name) + '</strong></button></div>' +
      '<div class="catalog-chats" id="catalog-chats-' + index + '"' + (expanded ? '' : ' hidden') + '>' +
      (expanded ? project.threads.map((thread) => '<button class="catalog-thread" type="button" data-catalog-project="' + index +
        '" data-catalog-thread="' + escape(thread.id) + '" aria-current="' + (current && selectedThread === thread.id) +
        '" title="' + escape(thread.name) + '"><span>' + escape(thread.name) + '</span></button>').join('') ||
        '<p class="muted small catalog-empty">暂无会话</p>' : '') + '</div></section>';
  }).join('');
}

function applyPanes() {
  for (const [pane, sidebar] of [['projects', 'codex-projects'], ['sessions', 'project-sessions']]) {
    $('map-page').classList.toggle(pane + '-open', panes[pane]);
    $('toggle-' + pane).setAttribute('aria-expanded', String(panes[pane]));
    $(sidebar).hidden = !panes[pane];
  }
  if (panes.projects) renderCatalog();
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
  saveView();
}

function applyPaneWidths() {
  const widths = workspace?.settings.sidebarWidths ?? {};
  for (const [name, property] of Object.entries(paneProperties)) {
    $('map-page').style.setProperty(property, widths[name] ? widths[name] + 'px' : '');
  }
}

for (const handle of document.querySelectorAll('[data-pane]')) {
  const name = handle.dataset.pane;
  const pane = $(paneElements[name]);
  const direction = name === 'inspector' ? -1 : 1;
  let start;
  let pending;
  const resize = (width) => {
    const limit = innerWidth * (name === 'inspector' ? (desktopWindow ? .30 : .45) : .25);
    const size = Math.round(Math.min(560, Math.max(150, Math.min(limit, width))));
    $('map-page').style.setProperty(paneProperties[name], size + 'px');
    handle.setAttribute('aria-valuenow', String(size));
    return size;
  };
  const save = async (size) => {
    try {
      const saved = await api('/settings', { widths: { [name]: size } }, 'PATCH');
      workspace.settings.sidebarWidths = saved.sidebarWidths;
    } catch (error) { applyPaneWidths(); reportError(error); }
    finally { resizingPane = false; }
  };
  handle.setAttribute('aria-valuemin', '150');
  handle.setAttribute('aria-valuemax', '560');
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !workspace || resizingPane) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    handle.classList.add('resizing');
    resizingPane = true;
    start = { x: event.clientX, width: pane.getBoundingClientRect().width };
    pending = undefined;
  });
  handle.addEventListener('pointermove', (event) => {
    if (start) pending = resize(start.width + (event.clientX - start.x) * direction);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    handle.addEventListener(type, () => {
      if (!start) return;
      start = undefined;
      handle.classList.remove('resizing');
      if (type === 'pointerup' && pending) save(pending);
      else { resizingPane = false; applyPaneWidths(); }
    });
  }
  handle.addEventListener('keydown', (event) => {
    if (!workspace || resizingPane || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    resizingPane = true;
    save(resize(pane.getBoundingClientRect().width + direction * (event.key === 'ArrowRight' ? 16 : -16)));
  });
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

function updateRoundActions(node) {
  if (!node) return;
  const latest = graph.rows.get(node.thread.id)?.at(-1);
  $('latest-round').hidden = !latest?.turn || latest.key === node.key;
  const fold = $('fold-round');
  if (fold) fold.hidden = !graph.edges.some((edge) => edge.from === node.key);
}

function detailState() {
  const node = graph?.byKey.get(selected);
  if (!node) return '';
  const { thread, turn } = node;
  return JSON.stringify([
    node.key, turn, thread.name, thread.anchor, thread.archived, thread.canFork, thread.canSend, thread.canArchive,
    thread.status, thread.canControl, thread.canDelete, thread.activeTurnId, thread.desktopUrl,
    detailTab === 'context' ? [thread.cwd, thread.context, thread.focus] : canQuote()
  ]);
}

function canQuote() {
  return workspace.threads.some((thread) => thread.canSend && !thread.archived && thread.status !== 'active');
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
  const headline = turn?.prompt || (turn ? '附件消息' : thread.name);
  const inherited = thread.anchor
    ? ' · 继承 ' + thread.inheritedCount + ' 轮'
    : (thread.parent ? ' · 分叉轮次未知' : '');
  const canFork = turn?.status === 'completed' && turn.canFork && !thread.archived && thread.canFork;
  const canSend = !thread.archived && thread.canSend;
  const desktop = thread.desktopUrl && /^codex:\/\/threads\/[0-9a-f-]+$/i.test(thread.desktopUrl);
  root.innerHTML =
    '<div class="detail-head"><div class="detail-label"><i class="dot ' + (thread.parent ? 'teal' : 'indigo') +
    '"></i> ' + (turn ? '第 ' + turn.number + ' 轮' : '会话') +
    '<button class="source-link" id="latest-round" data-action="latest" hidden>查看最新一轮 ↓</button>' +
    '<button class="icon-button" data-action="close" aria-label="关闭详情">×</button></div>' +
    '<h2>' + escape(headline) + '</h2><p>' + escape(thread.name + inherited) +
    (turn?.time ? ' · ' + escape(formatDate(turn.time)) : '') + '</p></div>' +
    '<p id="turn-configuration" class="turn-configuration" hidden></p>' +
    '<div class="detail-tabbar">' + componentButton('response', '对话') +
    componentButton('tools', '工具' + (turn?.tools ? ' ' + turn.tools : '')) +
    componentButton('context', '分支上下文') + '</div>' +
    '<div id="detail-body" class="detail-body"></div>' +
    '<div class="detail-footer">' +
    (canFork ? '<button class="button primary" data-action="fork">↳ 从这里分支</button>' : '') +
    (canSend ? '<button class="button" data-action="send">' + (thread.status === 'active' && thread.canControl ? '补充消息' : '继续会话') + '</button>' : '') +
    (desktop ? '<a class="button" href="' + escape(thread.desktopUrl) + '">在 Codex 打开 ↗</a>' : '') +
    (thread.canControl && thread.activeTurnId ? '<button class="button" data-action="interrupt">停止生成</button>' : '') +
    (thread.canDelete ? '<button class="button danger" data-action="delete">删除会话</button>' : '') +
    (thread.source === 'isolated' ? '<button class="button" data-action="resume-command">复制 Codex 恢复命令</button>' : '') +
    (thread.canArchive ? '<button class="button" data-action="archive">' + menu + '</button>' : '') +
    '</div>';
  updateRoundActions(node);
  if (turn && detailTab === 'context') {
    api('/turn?' + new URLSearchParams({ thread: thread.id, turn: turn.id })).then((body) => {
      if (stamp === detailEpoch) renderTurnConfiguration(body);
    }).catch(() => {});
  }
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
  renderTurnConfiguration(body);
  const warning = body.more ? '<p class="muted small">' + (node.thread.source === 'desktop'
    ? '还有更多记录，可在 Codex 中查看原会话。' : '已显示前 50 个条目。') + '</p>' : '';
  if (detailTab === 'tools') {
    $('detail-body').innerHTML = body.tools?.map((tool) => '<details class="tool-entry"><summary>' +
      escape(tool.name) + '</summary><pre class="output" data-selectable>' + escape(tool.detail || tool.status) +
      '</pre></details>').join('') + warning || '<p class="muted">此轮没有已记录的工具过程。</p>';
    return;
  }
  const messages = body.messages?.length ? body.messages : [
    { role: 'user', text: body.prompt || node.turn.prompt }, { role: 'assistant', text: body.answer }
  ];
  const lastReply = messages.findLastIndex((message) => message.role === 'assistant');
  let inputs = 0;
  const fileStatus = { missing: '文件不存在', inaccessible: '本机无法访问', unresolved: '记录未提供本机路径' };
  const attachmentList = (fileList, index) => {
    const rows = (fileList ?? []).map((file, fileIndex) => '<div class="attachment-row" title="' + escape(file.path) +
      '"><span>' + escape(file.name) + '</span>' + (file.exists
        ? '<button class="source-link" data-attachment="' + index + ':' + fileIndex + '">' +
          (desktopWindow ? '定位文件' : '复制文件路径') + '</button>'
        : '<small>' + (fileStatus[file.status] ?? '文件不存在或不可访问') + '</small>') + '</div>').join('');
    return rows ? '<div class="attachment-list" aria-label="附件">' + rows + '</div>' : '';
  };
  const timeline = messages.map((message, index) => {
    const files = attachmentList(message.files, index);
    if (message.role === 'assistant') {
      return '<div class="turn-message"><h3>Codex 回复</h3><div class="response-text" data-selectable' +
        (index === lastReply ? ' id="response-text"' : '') + '>' + escape(message.text) + '</div>' + files + '</div>';
    }
    const label = ++inputs === 1 ? '用户提问' : '补充消息 ' + (inputs - 1);
    return '<div class="turn-message' + (inputs > 1 ? ' turn-supplement' : '') + '"><h3>' + label + '</h3>' +
      (message.text ? '<div class="prompt-box" data-selectable>' + escape(message.text) + '</div>' : '') + files + '</div>';
  }).join('');
  $('detail-body').innerHTML = timeline + (lastReply < 0
    ? '<div><h3>Codex 回复</h3><div id="response-text" class="response-text" data-selectable></div></div>' : '') +
    warning + '<div class="field-inline">' +
    (canQuote()
      ? '<button class="source-link" data-action="quote">引用选中文字</button>' : '') +
    '<button class="source-link" id="fold-round" data-action="fold" hidden>' +
    (folded.has(node.key) ? '展开后续轮次' : '折叠后续轮次') + '</button>' +
    '</div>';
  updateRoundActions(node);
}

function renderTurnConfiguration(body) {
  const label = $('turn-configuration');
  const config = [body.model, body.reasoningEffort && '思考 ' + (effortNames[body.reasoningEffort] ?? body.reasoningEffort)].filter(Boolean);
  if (label && config.length) {
    label.textContent = config.join(' · ');
    label.hidden = false;
  }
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
    '<p class="modal-error" role="alert" hidden></p>' +
    '<div class="modal-actions"><button class="button" type="button" id="cancel-modal">取消</button>' +
    '<button class="button primary" type="submit">' + escape(label) + '</button></div></form>';
  const form = $('dialog-content').querySelector('form');
  $('cancel-modal').onclick = () => dialog.close();
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    const status = form.querySelector('.modal-error');
    status.hidden = true;
    submit.disabled = true;
    try {
      await action(new FormData(form));
      dialog.close();
    } catch (error) {
      status.textContent = error.message;
      if (/^codex:\/\/threads\/[0-9a-f-]+$/i.test(error.codexUrl ?? '')) {
        const link = document.createElement('a');
        link.className = 'source-link';
        link.href = error.codexUrl;
        link.textContent = '在 Codex 中打开';
        const parts = error.message.split(link.textContent);
        status.replaceChildren(parts[0] + (parts.length === 1 ? '请' : ''), link, parts.length > 1 ? parts.slice(1).join(link.textContent) : '。');
      }
      status.hidden = false;
      submit.disabled = false;
    }
  };
  form.onkeydown = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing && !form.querySelector('[type="submit"]').disabled) {
      event.preventDefault();
      form.requestSubmit();
    }
  };
  dialog.showModal();
  bindModelFields(form);
  const input = form.querySelector('[data-initial-focus]') ?? form.querySelector('input, textarea, select');
  input?.focus({ preventScroll: true });
  desktopWindow?.focusEditor().then(() => {
    if (dialog.open && !form.contains(document.activeElement)) input?.focus({ preventScroll: true });
  }).catch(reportError);
}

async function showResult(id, message, turnId) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try { await refresh(); }
    catch (error) {
      notify(message + '，暂时无法刷新地图。' + error.message, true);
      return;
    }
    if (forThread(id)) break;
    if (!workspace.capabilities.nativeWrites) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  showView('map');
  const requested = nodeKey(id, turnId);
  const key = turnId && graph.byKey.has(requested) ? requested : forThread(id);
  if (graph.byKey.has(key)) selectNode(key, { center: true });
  notify(message);
}

function openNew(prompt = '') {
  if (!workspace?.capabilities.create) return;
  const native = workspace.capabilities.nativeWrites;
  const previous = workspace.threads.find((thread) => thread.id === selectedThread);
  const previousModel = previous?.model || workspace.settings.defaultModel;
  const content = '<label class="field">会话名称<input name="name" maxlength="80" placeholder="例如：会话地图接口验证"></label>' +
    (workspace.mode !== 'demo' ? modelFields(previousModel, previous?.reasoningEffort || workspace.settings.reasoningEffort) : '') +
    (workspace.capabilities.send
      ? '<label class="field">首条消息<textarea name="prompt" maxlength="14000" data-initial-focus' + (native ? ' required' : '') + '>' +
        escape(prompt) + '</textarea></label>' +
        (native ? '<p class="muted small">会话会保存到 Codex 的当前工作区。地图发起的轮次使用只读文件权限。</p>' : '')
      : '<p>当前模式可以创建隔离会话。聊天功能需要为隔离环境配置模型。</p>');
  modal(prompt ? '带交接稿开新会话' : '新建会话', content, '创建', async (data) => {
    const result = await api('/create', { name: data.get('name'), prompt: data.get('prompt'), model: data.get('model'), effort: data.get('effort') });
    await showResult(result.id, '已创建会话', result.turnId);
    if (native) scheduleActiveRefresh();
  });
}

function openSend(node, text = '', quote = false) {
  const supplement = !quote && node.thread.canControl && node.thread.activeTurnId;
  const targets = workspace.threads.filter((thread) => thread.canSend && !thread.archived && thread.status !== 'active');
  const context = quote ? '<label class="field">发送到<select name="target">' +
    targets.map((thread) => '<option value="' + escape(thread.id) + '" ' + (thread.id === node.thread.id ? 'selected' : '') +
      '>' + escape(thread.name) + '</option>').join('') + '</select></label>' :
    '<p>将发送到「' + escape(node.thread.name) + '」的最新位置。</p>';
  const shortcuts = workspace.shortcuts.length ? '<div class="shortcut-list">' + workspace.shortcuts
    .map((item, i) => '<button class="button subtle" type="button" data-shortcut="' + i + '">' + escape(item) + '</button>').join('') +
      '</div>' : '';
  const previousModel = node.thread.model || workspace.settings?.defaultModel || '';
  modal(quote ? '引用到会话' : supplement ? '补充消息' : '继续当前会话', context +
    (!supplement && workspace.mode !== 'demo' ? modelFields(previousModel, node.thread.reasoningEffort || workspace.settings.reasoningEffort) : '') +
    '<label class="field">消息<textarea data-initial-focus name="prompt" required maxlength="14000">' +
    escape(text) + '</textarea></label>' + shortcuts, '发送', async (data) => {
    const target = quote ? workspace.threads.find((thread) => thread.id === data.get('target')) : node.thread;
    const result = await nativeRequest(supplement ? '/steer' : '/send', {
      threadId: target.id, turnId: supplement || undefined, prompt: data.get('prompt'),
      model: quote ? target.model : data.get('model'), effort: quote ? target.reasoningEffort : data.get('effort')
    }, target);
    await showResult(result.id, '消息已发送', result.turnId);
    if (workspace.mode !== 'demo') scheduleActiveRefresh();
  });
  $('dialog-content').querySelector('.shortcut-list')?.addEventListener('click', (event) => {
    const which = event.target.closest('[data-shortcut]')?.dataset.shortcut;
    if (which === undefined) return;
    const area = $('dialog-content').querySelector('textarea');
    const insert = (area.value && !area.value.endsWith('\n') ? '\n' : '') + workspace.shortcuts[+which];
    area.value = (area.value + insert).slice(0, 14000);
    area.focus();
  });
}

function openFork(node) {
  const { thread, turn } = node;
  if (!turn || !thread.canFork || thread.archived || !turn.canFork || turn.status !== 'completed') return;
  const fromDesktop = thread.source === 'desktop';
  modal('从第 ' + turn.number + ' 轮创建分支',
    '<p>继承「' + escape(thread.name) + '」到这一轮的历史。工作目录为 ' +
    escape(thread.cwd) + '，文件仍是当前版本。</p>' +
    (fromDesktop ? (workspace.capabilities.nativeWrites
      ? '<p>Codex 会保存新分支，两端可以查看同一份会话。</p>'
      : '<p>截至此轮的来源副本和新会话都保存在 Synapse 的隔离区。隔离区使用本项目作为运行目录。</p>') : ''),
    '创建分支', async () => {
      const result = await nativeRequest('/fork', { threadId: thread.id, turnId: turn.id }, thread);
      await showResult(result.id, '已创建分支');
    });
}

function closeCardMenu() {
  const menu = $('card-context-menu');
  menu.hidden = true;
  menu.replaceChildren();
}

function openCardMenu(node, x, y) {
  const menu = $('card-context-menu');
  const meta = node.turn?.cardMeta ?? node.thread.cardMeta ?? {};
  const canContinue = node.thread.canSend && !node.thread.archived;
  const canFork = node.turn?.canFork && node.thread.canFork && !node.thread.archived && node.turn.status === 'completed';
  menu.innerHTML = [
    canContinue && '<button type="button" data-card-menu="continue">' + (node.thread.activeTurnId && node.thread.canControl ? '补充消息' : '继续会话') + '</button>',
    canFork && '<button type="button" data-card-menu="fork">从这里分支</button>',
    node.thread.canControl && node.thread.activeTurnId && '<button type="button" data-card-menu="interrupt">停止生成</button>',
    node.thread.canDelete && '<button type="button" data-card-menu="delete">删除会话</button>',
    '<button type="button" data-card-menu="star">' + (meta.starred ? '取消标星' : '标星卡片') + '</button>',
    '<button type="button" data-card-menu="color">设置背景色</button>',
    '<button type="button" data-card-menu="open">打开详情</button>'
  ].filter(Boolean).join('');
  menu.hidden = false;
  menu.dataset.key = node.key;
  menu.style.left = Math.min(x, innerWidth - 190) + 'px';
  menu.style.top = Math.min(y, innerHeight - menu.offsetHeight - 8) + 'px';
}

function openSettings() {
  showView('settings');
}

function openCreateProject() {
  if (!workspace.capabilities.projectCreate) return;
  let directory = workspace.workspacePath;
  modal('新建 Codex 项目',
    '<label class="field">项目名称<input name="name" required maxlength="100"></label>' +
    '<div class="field">项目文件夹<p id="project-folder" data-selectable>' + escape(directory) + '</p>' +
    (desktopWindow ? '<button id="choose-project-folder" type="button" class="button">选择文件夹</button>' : '') + '</div>',
    '创建项目', async (data) => {
      const created = await api('/project/create', { name: data.get('name'), directory });
      expandedProjects.add(created.id);
      try { await refresh(); }
      catch (error) { notify('项目已创建。刷新列表时遇到问题：' + error.message, true); return; }
      if (desktopWindow && workspace.desktopProjects?.some((project) => project.id === created.id)) {
        try {
          if (!panes.projects) {
            panes.projects = true;
            applyPanes();
            await desktopWindow.setPanes(panes);
          }
          if (await desktopWindow.openProject(directory, created.id)) return;
        } catch (error) { notify('项目已创建。打开时遇到问题：' + error.message, true); return; }
      }
      notify('已创建 Codex 项目');
    });
  const choose = $('choose-project-folder');
  if (choose) choose.onclick = async () => {
    try {
      const selected = await desktopWindow.chooseProjectFolder();
      if (selected) $('project-folder').textContent = directory = selected;
    } catch (error) { reportError(error); }
  };
}

function renderSettings() {
  if (!workspace) return;
  const settings = workspace.settings ?? { syncMode: 'sync', defaultModel: '' };
  const map = mapSettings(workspace.mapSettings);
  const canCreateProject = Boolean(workspace.capabilities.projectCreate);
  $('settings-page').innerHTML = '<div class="settings-header"><div><h1>应用设置</h1>' +
    '<p>集中管理会话来源、模型、地图外观和项目操作。</p></div><button class="button" id="settings-back">返回会话地图</button></div>' +
    '<div class="settings-grid">' +
    '<section class="settings-panel"><h2>同步与权限</h2><p>同步模式决定地图是否向 Codex 写入新会话、消息、分支和归档操作。</p>' +
    '<label class="field">工作模式<select id="settings-sync"><option value="sync" ' + (settings.syncMode === 'sync' ? 'selected' : '') + '>同步模式</option><option value="browse" ' + (settings.syncMode === 'browse' ? 'selected' : '') + '>仅浏览</option></select></label>' +
    '<div class="settings-status"><i class="dot ' + (settings.syncMode === 'browse' ? '' : 'legend-branch') + '"></i><strong>' + (settings.syncMode === 'browse' ? '当前不会写入 Codex' : '当前允许同步写入') + '</strong></div></section>' +
    '<section class="settings-panel"><h2>模型</h2><p>新建会话优先沿用当前选中的会话配置，其次使用这里的默认值。</p>' +
    modelFields(settings.defaultModel, settings.reasoningEffort, true) + '</section>' +
    '<section class="settings-panel"><h2>地图显示</h2><label class="check"><input id="settings-snap" type="checkbox"' + (map.snap ? ' checked' : '') + '> 拖动卡片时吸附到网格</label><label class="check"><input id="settings-colors" type="checkbox"' + (map.differentiate ? ' checked' : '') + '> 区分会话和轮次颜色</label><label class="field">卡片拖动方式<select id="settings-drag-mode"><option value="grip" ' + (map.cardDragMode === 'grip' ? 'selected' : '') + '>仅拖动右上角六个点</option><option value="card" ' + (map.cardDragMode === 'card' ? 'selected' : '') + '>按住卡片左键拖动</option></select></label>' +
    '<div class="map-color-list">' + Object.entries(colorOptions).map(([key, option]) => '<label><input type="color" data-settings-color="' + key + '" value="' + map.colors[key] + '"> ' + option.label + '</label>').join('') + '</div></section>' +
    '<section class="settings-panel"><h2>快捷键和快捷追问</h2><p>画布快捷键包含 F 定位、Ctrl+Z 撤销、Ctrl+Shift+Z 或 Ctrl+Y 重做。快捷追问词每行一条。</p><label class="field">快捷追问词<textarea id="settings-shortcuts" maxlength="650">' + escape(workspace.shortcuts.join('\n')) + '</textarea></label></section>' +
    '<div class="settings-save"><button class="button primary" id="save-settings">保存设置</button></div>' +
    (desktopWindow ? '<section class="settings-panel"><h2>桌面窗口</h2><div class="field-inline"><button type="button" class="button" id="settings-pin">切换窗口置顶</button><button type="button" class="button" id="settings-data">打开数据文件夹</button></div><label class="field">会话来源<select id="settings-source"><option value="desktop">本机 Codex 会话</option><option value="isolated">项目隔离会话</option><option value="demo">演示地图</option></select></label><button type="button" class="button" id="settings-workspace">切换工作目录</button></section>' : '') +
    '<section class="settings-panel wide"><h2>Codex 项目</h2><p>在当前 Codex 工作区创建项目。项目创建后可以从左侧 Codex 工作区列表切换。</p>' +
    (canCreateProject ? '<button class="button" id="create-project">创建项目</button>' : '<div class="settings-status">在本机 Codex 同步模式中可创建项目。</div>') +
    '<p class="muted small">也可从 Codex 桌面侧栏的项目入口添加项目，选择本机文件夹，再回到地图刷新工作区。仅在 ChatGPT 网页账户内创建的项目没有本机 Codex 工作目录。</p></section></div>';
  const page = $('settings-page');
  bindModelFields(page);
  $('settings-back').onclick = () => showView('map');
  $('save-settings').onclick = async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await api('/settings', {
        syncMode: $('settings-sync').value,
        defaultModel: page.querySelector('[name=model]').value,
        reasoningEffort: page.querySelector('[name=effort]').value,
        map: {
          snap: $('settings-snap').checked, differentiate: $('settings-colors').checked, cardDragMode: $('settings-drag-mode').value,
          colors: Object.fromEntries([...page.querySelectorAll('[data-settings-color]')].map((input) => [input.dataset.settingsColor, input.value]))
        },
        shortcuts: $('settings-shortcuts').value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)
      }, 'PATCH');
      await refresh();
      notify('已保存应用设置');
    } catch (error) { reportError(error); }
    finally { button.disabled = false; }
  };
  $('create-project')?.addEventListener('click', openCreateProject);
  if (desktopWindow) {
    $('settings-pin').onclick = () => desktopWindow.keepOnTop().then((pinned) => notify(pinned ? '窗口已置顶' : '已取消置顶')).catch(reportError);
    $('settings-data').onclick = () => desktopWindow.showData().catch(reportError);
    $('settings-workspace').onclick = () => desktopWindow.chooseWorkspace().catch(reportError);
    $('settings-source').value = workspace.mode;
    $('settings-source').onchange = (event) => desktopWindow.switchMode(event.target.value).catch(reportError);
  }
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
  }, 900);
}

function controlConversation(action, thread) {
  if (action === 'interrupt') {
    modal('停止生成', '<p>停止「' + escape(thread.name) + '」当前轮次。之后可继续发送消息。</p>', '停止生成', async () => {
      await nativeRequest('/interrupt', { threadId: thread.id, turnId: thread.activeTurnId }, thread);
      scheduleActiveRefresh();
      notify('已请求停止生成');
    });
  }
  if (action === 'delete') {
    modal('永久删除会话', '<p>「' + escape(thread.name) + '」及其会话记录将从当前会话来源删除。此操作无法撤销。</p>', '永久删除', async () => {
      await nativeRequest('/delete', { threadId: thread.id }, thread);
      try { await refresh(); notify('已删除会话'); }
      catch (error) { notify('会话已删除，刷新失败：' + error.message, true); }
    });
  }
}

$('inspector').addEventListener('mousedown', (event) => {
  if (event.target.closest('[data-action="quote"]')) event.preventDefault();
});
$('inspector').addEventListener('click', (event) => {
  const attachment = event.target.closest('[data-attachment]')?.dataset.attachment;
  if (attachment && detailCache?.key === selected) {
    const node = graph.byKey.get(selected);
    const [message, file] = attachment.split(':').map(Number);
    const entry = detailCache.body.messages?.[message]?.files?.[file];
    if (node?.turn && entry?.exists) {
      (desktopWindow ? desktopWindow.showAttachment(node.thread.id, node.turn.id, message, file) :
        navigator.clipboard.writeText(entry.path).then(() => notify('已复制文件路径')))
        .catch((error) => { reportError(error); detailCache = undefined; renderDetail(); });
    }
    return;
  }
  const tab = event.target.closest('[data-detail-tab]')?.dataset.detailTab;
  if (tab) { detailTab = tab; renderDetail(); return; }
  const action = event.target.closest('[data-action]')?.dataset.action;
  const node = graph?.byKey.get(selected);
  if (!node || !action) return;
  const { thread, turn } = node;
  if (action === 'close') setDetails(false);
  if (action === 'latest') {
    const latest = graph.rows.get(thread.id)?.at(-1);
    if (latest?.turn) openSource({ threadId: thread.id, turnId: latest.turn.id });
  }
  if (action === 'send') openSend(node);
  if (action === 'delete' || action === 'interrupt') controlConversation(action, thread);
  if (action === 'resume-command') {
    navigator.clipboard.writeText('node server/codex-local.mjs resume ' + thread.id)
      .then(() => notify('已复制命令，请在项目目录中运行')).catch(reportError);
  }
  if (action === 'quote') {
    const selection = window.getSelection();
    const response = textRegion(selection?.anchorNode);
    const quote = response?.matches('.response-text') && $('inspector').contains(response) && response.contains(selection?.focusNode)
      ? selection.toString().trim() : '';
    if (!quote) { notify('先在回复中选择需要引用的文字'); return; }
    openSend(node, '引用「' + thread.name + '」第 ' + turn.number + ' 轮：\n' + quote.slice(0, 4500) + '\n\n', true);
  }
  if (action === 'anchor') openSource(thread.anchor);
  if (action === 'fold') {
    recordView(() => {
      if (folded.has(node.key)) folded.delete(node.key);
      else folded.add(node.key);
      renderGraph();
      renderDetail();
      saveView();
    });
  }
  if (action === 'fork') {
    openFork(node);
  }
  if (action === 'archive') {
    modal(thread.archived ? '恢复会话' : '归档会话',
      '<p>' + escape(thread.name) + '</p>', thread.archived ? '恢复' : '归档', async () => {
        await nativeRequest('/archive', { threadId: thread.id, archived: !thread.archived }, thread);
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

function openSource(source, { minScale = 0, preserveTab = false } = {}) {
  if (!source) return;
  const thread = workspace.threads.find((entry) => entry.id === source.threadId);
  if (thread?.archived) {
    $('show-archived').checked = true;
    refreshGraph();
  }
  const node = source.turnId ? graph.findTurn(source.threadId, source.turnId) : graph.byKey.get(source.key);
  if (!node) { notify('该来源轮次不在当前会话列表中'); return; }
  const incoming = new Map(graph.edges.map((edge) => [edge.to, edge.from]));
  const seen = new Set();
  for (let key = incoming.get(node.key); key && !seen.has(key); key = incoming.get(key)) {
    seen.add(key);
    folded.delete(key);
  }
  $('search').value = '';
  branchOnly = false;
  showView('map');
  selectNode(node.key, { preserveTab });
  graphControl.center(node.key, minScale);
}

function locateSelection() {
  const node = graph?.byKey.get(selected);
  if (!node) return;
  recordView(() => openSource({ threadId: node.thread.id, turnId: node.turn?.id, key: node.key },
    { minScale: .8, preserveTab: true }));
}

function mapViewState() {
  return { camera: graphControl.getCamera(), folded: [...folded], branchOnly, scope, search: $('search').value };
}

function applyViewState(state) {
  $('search').value = state.search;
  branchOnly = state.branchOnly;
  folded.clear();
  for (const key of state.folded) folded.add(key);
  setScope(state.scope);
  applyCamera(state.camera);
  if (details) renderDetail();
}

function recordView(operation) {
  const before = mapViewState();
  operation();
  const after = mapViewState();
  remember({ backward: () => applyViewState(before), forward: () => applyViewState(after) }, before, after);
}

function showView(mode) {
  view = mode;
  $('map-page').hidden = mode !== 'map';
  $('overview-page').hidden = mode !== 'overview';
  $('settings-page').hidden = mode !== 'settings';
  for (const item of ['map', 'overview']) {
    $(item + '-tab').classList.toggle('active', item === mode);
    if (item === mode) $(item + '-tab').setAttribute('aria-current', 'page');
    else $(item + '-tab').removeAttribute('aria-current');
  }
  if (mode === 'overview' && workspace) {
    renderOverview();
    if (managerOpen) loadManager();
  }
  if (mode === 'settings' && workspace) renderSettings();
}

function renderOverview() {
  const { stats, decisions, threads } = workspace;
  $('overview-page').innerHTML = '<div class="overview-header"><div><h1>项目总览</h1>' +
    '<p class="muted">检查会话进度、汇总分支，并整理可交接的材料。</p></div><div class="overview-actions">' +
    (workspace.pluginUrl?.startsWith('codex://plugins/codex-synapse-desktop?') ?
      '<a class="button" href="' + escape(workspace.pluginUrl) + '">桌面插件 ↗</a>' : '') +
    '<button id="manager-toggle" class="button ' + (managerOpen ? 'subtle' : 'primary') +
    '" aria-pressed="' + managerOpen + '">' + (managerOpen ? '关闭统筹对话' : '打开统筹对话') + '</button></div></div>' +
    '<div class="stats"><button class="stat" data-stat="all">活跃会话<b>' + stats.threads + '</b></button>' +
    '<button class="stat" data-stat="branches">原生会话分支<b>' + stats.branches + '</b></button><button class="stat" data-stat="all">独立轮次<b>' +
    stats.turns + '</b></button></div><div class="overview-grid' + (managerOpen ? ' with-manager' : '') + '">' +
    (managerOpen ? '<section class="overview-panel manager-panel" id="manager-panel" aria-label="统筹对话"></section>' : '') +
    '<section class="overview-panel brief-panel">' +
    '<h2>统筹与交接</h2><label class="field">目标<input id="brief-question" maxlength="500" placeholder="例如：比较两条路线并整理下一步" value="' +
    escape(overviewQuestion) + '"></label><div class="selection-list">' +
    threads.filter((entry) => !entry.archived).map((thread) => '<label class="check"><input type="checkbox" data-brief-thread="' +
      escape(thread.id) + '" ' + (selectedBriefThreads.has(thread.id) ? 'checked' : '') + '> ' + escape(thread.name) +
      '<span>' + thread.totalTurns + ' 轮</span></label>').join('') +
    '</div><div><button id="build-brief" class="button primary">生成交接稿</button></div>' +
    (brief ? '<label class="field">交接稿<textarea id="brief-text" style="min-height:245px" maxlength="14000">' + escape(briefText) +
      '</textarea></label><div>' + brief.sources.map((source, i) => '<button class="source-link" data-brief-source="' + i +
      '">' + escape(source.label) + '</button>').join(' · ') + '</div><div class="field-inline"><button class="button" id="copy-brief">复制交接稿</button>' +
      (workspace.capabilities.send && workspace.capabilities.create ? '<button class="button subtle" id="handoff">带交接稿开新会话</button>' : '') +
      '<button class="button subtle" id="prepare-desktop-handoff">准备桌面交接</button></div>' +
      (desktopHandoff?.source === briefText && desktopHandoff.codexUrl.startsWith('codex://threads/new?')
        ? '<div class="desktop-handoff"><a class="button primary" id="open-desktop-handoff" href="' + escape(desktopHandoff.codexUrl) +
          '">打开 Codex 草稿 ↗</a><p class="muted small">' + escape(desktopHandoff.file) + '</p></div>' : '') : '') +
    '</section><section class="overview-panel decision-panel"><h2>已确认的项目决定</h2><form id="decision-form" class="field">' +
    '<div class="field-inline"><input id="decision-text" maxlength="1000" placeholder="记录一项已确认的决定" required>' +
    '<button type="submit" class="button">记录</button></div></form><ul class="decision-list">' +
    (decisions.length ? decisions.toReversed().map((decision) => '<li>' + escape(decision.text) +
      (decision.source ? '<button class="source-link" data-decision-source="' + escape(decision.id) + '">查看来源卡片</button>' : '') +
    '</li>').join('') : '<li class="muted">暂无项目决定。</li>') + '</ul></section></div>';
  $('manager-toggle').onclick = () => {
    managerOpen = !managerOpen;
    renderOverview();
    if (managerOpen) {
      loadManager();
      $('manager-message')?.focus({ preventScroll: true });
    }
  };
  $('brief-question').oninput = (event) => { overviewQuestion = event.target.value; };
  if ($('brief-text')) $('brief-text').oninput = (event) => {
    briefText = event.target.value;
    if (desktopHandoff && desktopHandoff.source !== briefText) {
      desktopHandoff = undefined;
      $('open-desktop-handoff')?.closest('.desktop-handoff')?.remove();
    }
  };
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
  if ($('prepare-desktop-handoff')) $('prepare-desktop-handoff').onclick = async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    const source = briefText;
    try {
      desktopHandoff = { ...await api('/handoffs', { text: source }), source };
      renderOverview();
      $('open-desktop-handoff')?.focus();
      notify('交接稿已保存到项目');
    } catch (error) {
      button.disabled = false;
      reportError(error);
    }
  };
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
  if (managerOpen) renderManager();
}

function renderManager() {
  const panel = $('manager-panel');
  if (!panel) return;
  const entries = manager?.entries ?? [];
  const pending = entries.at(-1)?.status === 'inProgress';
  const names = { summary: '汇总分支', organize: '建议整理', handoff: '起草交接', stats: '查询统计' };
  panel.innerHTML = '<div class="manager-heading"><h2>统筹对话</h2><span class="mode-badge">' +
    (manager?.usesModel ? '项目隔离模型' : '本地整理') + '</span></div>' +
    '<p class="muted small">使用已勾选的分支作为来源。统计按整个工作区计算。</p>' +
    '<div class="manager-history" id="manager-history" aria-live="polite">' +
    (entries.length ? entries.map((entry) => '<article class="manager-exchange"><header><strong>' +
      escape(names[entry.task] ?? entry.task) + '</strong><span>' + escape(formatDate(entry.time)) +
      '</span></header><p class="manager-question" data-selectable>' + escape(entry.prompt) +
      '</p><div class="manager-reply" data-selectable>' + escape(entry.status === 'inProgress' ? '正在整理…' : entry.reply) + '</div>' +
      (entry.sources.length ? '<div class="manager-sources">' + entry.sources.map((source, i) =>
        '<button type="button" class="source-link" data-manager-entry="' + escape(entry.id) + '" data-manager-source="' +
        i + '">' + escape(source.label) + '</button>').join('') + '</div>' : '') +
      (entry.status === 'completed' && entry.groups?.length ? '<div class="manager-sources">' +
        entry.groups.map((group, i) => '<button class="button subtle" type="button" data-group-entry="' + escape(entry.id) +
          '" data-apply-group="' + i + '">采用分组 · ' + escape(group.name) + '</button>').join('') + '</div>' : '') +
      (entry.status === 'completed' && entry.task !== 'stats' ?
        '<button class="source-link" type="button" data-manager-draft="' + escape(entry.id) + '">带入交接稿</button>' : '') +
      '</article>').join('') : '<p class="muted small">例如：「总结会话地图与性能分支的结果，列出下一步。」</p>') +
    '</div><form id="manager-form" class="manager-form"><label class="field">操作<select id="manager-task">' +
    Object.entries(names).map(([key, label]) => '<option value="' + key + '" ' + (managerTask === key ? 'selected' : '') + '>' +
    label + '</option>').join('') + '</select></label><label class="field">问题<textarea id="manager-message" required maxlength="1500">' +
    escape(managerPrompt) + '</textarea></label><button class="button primary" type="submit" ' +
    (pending ? 'disabled' : '') + '>发送</button></form>';
  const history = $('manager-history');
  history.scrollTop = history.scrollHeight;
  $('manager-task').onchange = (event) => { managerTask = event.target.value; };
  $('manager-message').oninput = (event) => { managerPrompt = event.target.value; };
  $('manager-form').onsubmit = async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      manager = await api('/manager', { task: managerTask, prompt: managerPrompt, threadIds: [...selectedBriefThreads] });
      managerPrompt = '';
      renderManager();
      pollManager();
    } catch (error) {
      button.disabled = false;
      reportError(error);
    }
  };
}

async function loadManager() {
  try {
    const data = await api('/manager');
    if (JSON.stringify(data) !== JSON.stringify(manager)) {
      const focused = document.activeElement?.id === 'manager-message';
      manager = data;
      renderManager();
      if (focused) $('manager-message')?.focus();
    }
    pollManager();
  } catch (error) { reportError(error); }
}

function pollManager() {
  clearTimeout(managerTimer);
  if (managerOpen && view === 'overview' && manager?.entries.at(-1)?.status === 'inProgress') {
    managerTimer = setTimeout(loadManager, 1500);
  }
}

$('overview-page').addEventListener('change', (event) => {
  const id = event.target.dataset.briefThread;
  if (!id) return;
  if (event.target.checked) selectedBriefThreads.add(id);
  else selectedBriefThreads.delete(id);
});
$('overview-page').addEventListener('click', (event) => {
  const el = event.target;
  const statistic = el.closest('[data-stat]')?.dataset.stat;
  if (statistic) {
    $('show-archived').checked = false;
    $('search').value = '';
    showView('map');
    branchOnly = statistic === 'branches';
    setScope('all');
    refreshGraph();
    if (branchOnly && matchingCards.length && !matchingCards.includes(selected)) selectNode(matchingCards[0]);
    graphControl.fit();
    return;
  }
  if (el.dataset.briefSource !== undefined) openSource(brief?.sources[+el.dataset.briefSource]);
  if (el.dataset.decisionSource) openSource(workspace.decisions.find((decision) => decision.id === el.dataset.decisionSource)?.source);
  if (el.dataset.managerEntry) {
    openSource(manager?.entries.find((entry) => entry.id === el.dataset.managerEntry)?.sources[+el.dataset.managerSource]);
  }
  if (el.dataset.groupEntry) {
    const group = manager?.entries.find((entry) => entry.id === el.dataset.groupEntry)?.groups[+el.dataset.applyGroup];
    if (!group) return;
    modal('采用分组', '<p>此分组只用于 Synapse 会话列表。</p><label class="field">分组名称<input name="name" maxlength="90" required value="' +
      escape(group.name) + '"></label>', '应用', async (data) => {
      workspace.groups = await api('/groups', { name: data.get('name'), threadIds: group.threadIds });
      renderGraph();
      notify('已添加分组');
    });
  }
  if (el.dataset.managerDraft) {
    const entry = manager?.entries.find((item) => item.id === el.dataset.managerDraft);
    if (!entry) return;
    brief = { text: entry.reply, sources: entry.sources };
    briefText = entry.reply;
    renderOverview();
    $('brief-text')?.scrollIntoView({ block: 'nearest' });
    $('brief-text')?.focus();
  }
});

async function refresh({ quiet = false } = {}) {
  const stamp = ++refreshEpoch;
  const response = await api('/workspace').catch((error) => {
    if (stamp === refreshEpoch && workspace?.mode === 'desktop') {
      desktopSyncError = error.message;
      updateDesktopBadge();
    }
    throw error;
  });
  if (stamp !== refreshEpoch) return;
  if (response.mode === 'desktop') {
    lastDesktopSync = Date.now();
    desktopSyncError = undefined;
  }
  if (quiet && workspace && ((response.mode === 'desktop' && !canApplyRefresh()) ||
      JSON.stringify(response) === JSON.stringify(workspace))) {
    if (response.mode === 'desktop') updateDesktopBadge();
    return;
  }
  const firstLoad = workspace == null;
  const previousDetail = quiet ? detailState() : null;
  workspace = response;
  if (!resizingPane) applyPaneWidths();
  $('catalog-create').hidden = !workspace.capabilities.projectCreate;
  updateSyncMenu();
  graphControl.setSettings(workspace.mapSettings);
  if (firstLoad && workspace.desktopProjects) {
    const activeProject = workspace.desktopProjects.find(currentProject);
    if (activeProject) expandedProjects.add(catalogKey(activeProject));
  }
  const badge = $('mode-badge');
  badge.textContent = workspace.settings.syncMode === 'browse' ? '仅浏览' :
    { demo: '演示模式', isolated: '项目隔离模式', desktop: '桌面只读' }[workspace.mode];
  badge.title = 'Codex Synapse v' + workspace.version;
  if (workspace.mode === 'desktop') updateDesktopBadge();
  const projectLabel = $('project-label');
  if (workspace.workspacePath) {
    projectLabel.title = workspace.workspacePath;
    projectLabel.textContent = workspace.desktopProjects?.find(currentProject)?.name ??
      workspace.workspacePath.split(/[\\/]/).filter(Boolean).at(-1);
    if (desktopWindow) {
      $('desktop-workspace-path').textContent = workspace.workspacePath;
      $('desktop-workspace-name').textContent = projectLabel.textContent;
      $('desktop-version').textContent = 'v' + workspace.version;
      for (const button of $('desktop-options').querySelectorAll('button[data-native-action]')) {
        button.classList.toggle('current-source', button.dataset.nativeAction === workspace.mode);
      }
    }
  }
  badge.classList.toggle('isolated', workspace.mode === 'isolated');
  badge.classList.toggle('desktop', workspace.mode === 'desktop');
  $('new-chat').disabled = !workspace.capabilities.create;
  if (firstLoad && workspace.preferences.camera) {
    graphControl.restoreCamera(workspace.preferences.camera);
    for (const key of workspace.preferences.folded ?? []) folded.add(key);
    selected = workspace.preferences.selected;
    scope = workspace.preferences.scope ?? 'all';
    graph = buildGraph(allowedThreads(), workspace.layout, lanes);
    selectedThread = graph.byKey.get(selected)?.thread.id;
    setScope(scope);
  } else {
    refreshGraph();
  }
  if (!graph.byKey.has(selected)) {
    const row = graph.rows.get(selectedThread) ?? graph.rows.values().next().value;
    const entry = row?.at(selectedThread ? -1 : Math.min(1, row.length - 1));
    selected = entry?.key;
    selectedThread = entry?.thread.id;
    renderGraph();
    graphControl.readable(selected);
  }
  if (!quiet || previousDetail !== detailState()) {
    detailCache = undefined;
    if (details) renderDetail();
  } else if (details) {
    updateRoundActions(graph.byKey.get(selected));
  }
  if (firstLoad) saveView();
  if (firstLoad) {
    const requestedThread = new URLSearchParams(location.search).get('thread');
    if (requestedThread && forThread(requestedThread)) selectNode(forThread(requestedThread), { center: true });
  }
  if (view === 'overview') renderOverview();
  if (view === 'settings' && !quiet) renderSettings();
}

$('threads').onclick = (event) => {
  const remove = event.target.closest('[data-remove-group]')?.dataset.removeGroup;
  if (remove) {
    api('/groups/remove', { id: remove }, 'PATCH').then((groups) => {
      workspace.groups = groups;
      renderGraph();
      notify('已取消分组');
    }).catch(reportError);
    return;
  }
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
$('search').oninput = () => {
  if (!workspace) return;
  renderGraph();
  if ($('search').value.trim() && matchingCards.length === 1) graphControl.center(matchingCards[0]);
};
$('show-archived').onchange = () => refresh().catch(reportError);
$('map-tab').onclick = () => showView('map');
$('overview-tab').onclick = () => showView('overview');
$('open-settings').onclick = openSettings;
$('rail-settings').onclick = openSettings;
$('catalog-create').onclick = openCreateProject;
function updateSyncMenu() {
  for (const button of $('sync-options').querySelectorAll('[data-sync-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.syncMode === workspace.settings.syncMode));
  }
}
$('sync-options').onclick = async (event) => {
  const button = event.target.closest('[data-sync-mode]');
  if (!button || !workspace) return;
  try {
    await api('/settings', { syncMode: button.dataset.syncMode }, 'PATCH');
    $('sync-options').hidePopover();
    await refresh();
  } catch (error) { reportError(error); }
};
$('refresh').onclick = () => refresh().then(() => notify('已刷新会话')).catch(reportError);
$('new-chat').onclick = () => openNew();
$('toggle-details').onclick = () => { if (workspace) { setDetails(!details); if (details) renderDetail(); } };
$('workspace-settings').onclick = () => {
  if (!workspace) return;
  const settings = mapSettings(workspace.mapSettings);
  modal('地图设置',
    '<label class="check"><input name="snap" type="checkbox"' + (settings.snap ? ' checked' : '') + '> 拖动卡片时吸附到网格</label>' +
    '<label class="field">卡片拖动方式<select name="cardDragMode"><option value="grip" ' + (settings.cardDragMode === 'grip' ? 'selected' : '') + '>仅拖动右上角六个点</option><option value="card" ' + (settings.cardDragMode === 'card' ? 'selected' : '') + '>按住卡片左键拖动</option></select></label>' +
    '<label class="check"><input name="differentiate" type="checkbox"' + (settings.differentiate ? ' checked' : '') + '> 按会话类型和轮次状态区分颜色</label>' +
    '<div class="map-color-list">' + Object.entries(colorOptions).map(([key, option]) =>
      '<label><input type="color" name="' + key + '" value="' + settings.colors[key] + '"> ' + option.label + '</label>').join('') + '</div>' +
    '<p class="muted small">Ctrl+Z 撤销 · Ctrl+Shift+Z 或 Ctrl+Y 重做 · F 定位当前轮次（画布有焦点时）</p>' +
    '<label class="field">快捷追问词 · 每行一条<textarea name="shortcuts" maxlength="650">' +
    escape(workspace.shortcuts.join('\n')) + '</textarea></label>', '保存', async (data) => {
      workspace.mapSettings = await api('/map-settings', {
        snap: data.has('snap'), differentiate: data.has('differentiate'), cardDragMode: data.get('cardDragMode'),
        colors: Object.fromEntries(Object.keys(colorOptions).map((key) => [key, data.get(key)]))
      }, 'PATCH');
      graphControl.setSettings(workspace.mapSettings);
      workspace.shortcuts = await api('/shortcuts', { values: String(data.get('shortcuts')).split(/\r?\n/).map((item) => item.trim()).filter(Boolean) }, 'PATCH');
      notify('已保存地图设置');
    });
};
$('all-scope').onclick = () => recordView(() => { branchOnly = false; setScope('all'); });
$('focus-scope').onclick = () => recordView(() => { branchOnly = false; setScope('focus'); });
function setScope(value) {
  scope = value;
  for (const mode of ['all', 'focus']) {
    $(mode + '-scope').classList.toggle('selected', mode === scope);
    $(mode + '-scope').setAttribute('aria-pressed', String(mode === scope));
  }
  if (workspace) renderGraph();
  saveView();
}
$('reflow').onclick = async () => {
  if (!workspace || changingLayout || replaying) return;
  try {
    const before = graphControl.getCamera();
    const changes = Object.entries(workspace.layout).map(([key, from]) => ({ key, from, to: null }));
    const action = layoutAction(changes);
    await action.forward();
    graphControl.fit();
    const after = graphControl.getCamera();
    remember({
      backward: async () => { await action.backward(); applyCamera(before); },
      forward: async () => { await action.forward(); applyCamera(after); }
    }, [before, changes], [after, []]);
    notify('已自动整理卡片');
  } catch (error) { reportError(error); }
};
$('locate-selection').onclick = locateSelection;
$('center-graph').onclick = () => graphControl.fit(true);
$('zoom-in').onclick = () => graphControl.zoom(1.15);
$('zoom-out').onclick = () => graphControl.zoom(1 / 1.15);
document.addEventListener('click', (event) => {
  const menu = $('card-context-menu');
  if (menu.hidden) return;
  const item = event.target.closest('[data-card-menu]');
  if (!item) { if (!event.target.closest('#card-context-menu')) closeCardMenu(); return; }
  const node = graph?.byKey.get(menu.dataset.key);
  closeCardMenu();
  if (!node) return;
  const action = item.dataset.cardMenu;
  if (action === 'continue') openSend(node);
  if (action === 'fork') openFork(node);
  if (action === 'interrupt' || action === 'delete') controlConversation(action, node.thread);
  if (action === 'open') { selectNode(node.key, { center: true }); graphControl.readable(node.key); }
  if (action === 'star') {
    const meta = node.turn?.cardMeta ?? node.thread.cardMeta ?? {};
    api('/card-meta', { key: node.key, starred: !meta.starred, color: meta.color }, 'PATCH')
      .then(() => refresh()).then(() => notify(meta.starred ? '已取消标星' : '已标星卡片')).catch(reportError);
  }
  if (action === 'color') {
    const meta = node.turn?.cardMeta ?? node.thread.cardMeta ?? {};
    modal('设置卡片背景色', '<label class="field">背景色<input type="color" name="color" value="' + (meta.color || '#ffffff') + '"></label>', '保存', async (data) => {
      await api('/card-meta', { key: node.key, starred: meta.starred, color: data.get('color') }, 'PATCH');
      await refresh();
      notify('已保存卡片背景色');
    });
  }
});
window.addEventListener('blur', closeCardMenu);
document.addEventListener('keydown', (event) => {
  if (!$('dialog').open && view === 'map' && !event.isComposing &&
      !event.target.closest?.('input, textarea, select, [contenteditable]') &&
      (event.ctrlKey || event.metaKey) && !event.altKey && ['z', 'y'].includes(event.key.toLowerCase())) {
    event.preventDefault();
    replayMap(event.key.toLowerCase() === 'z' && !event.shiftKey);
    return;
  }
  if (event.key === '/' && view === 'map' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName) &&
      !$('dialog').open && window.innerWidth > 560) {
    event.preventDefault();
    $('search').focus();
  }
});
setDetails(details);
if (desktopWindow) {
  document.body.classList.add('native-window');
  $('desktop-switch').hidden = false;
  $('sidebar-rail').hidden = false;
  applyPanes();
  for (const pane of ['projects', 'sessions']) {
    $('toggle-' + pane).onclick = () => {
      panes[pane] = !panes[pane];
      applyPanes();
      desktopWindow.setPanes(panes).catch(reportError);
    };
  }
  $('codex-project-list').onclick = async (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    try {
      if (button.hasAttribute('data-catalog-desktop')) {
        await desktopWindow.switchMode('desktop');
        return;
      }
      const { catalogExpand, catalogProject, catalogThread } = button.dataset;
      const project = workspace.desktopProjects[catalogExpand ?? catalogProject];
      if (!project) return;
      const path = project.roots[0];
      const key = catalogKey(project);
      if (catalogExpand !== undefined) {
        if (expandedProjects.has(key)) expandedProjects.delete(key);
        else expandedProjects.add(key);
        renderCatalog();
        $('codex-project-list').querySelector('[data-catalog-expand="' + catalogExpand + '"]')?.focus();
        return;
      }
      if (currentProject(project)) {
        if (catalogThread) selectNode(forThread(catalogThread), { center: true });
        return;
      }
      await desktopWindow.openProject(path, project.id, catalogThread);
    } catch (error) { reportError(error); }
  };
  const pin = $('desktop-options').querySelector('[data-native-action="pin"]');
  desktopWindow.status().then((status) => {
    if (status.panes) { panes = status.panes; applyPanes(); }
    pin.setAttribute('aria-pressed', String(status.pinned));
    const choices = (status.recentWorkspaces ?? []).filter((path) => status.mode !== 'desktop' || path !== status.workspace);
    if (choices.length) {
      const recents = $('desktop-recents');
      recents.innerHTML = '<span class="muted small desktop-recents-label">最近工作区</span>' +
        choices.map((path) => '<button type="button" data-native-action="recent" data-workspace-path="' + escape(path) +
          '" title="' + escape(path) + '">' + escape(path.split(/[\\/]/).filter(Boolean).at(-1)) + '</button>').join('');
      recents.hidden = false;
    }
  }).catch(reportError);
  $('desktop-options').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-native-action]');
    if (!button) return;
    const action = button.dataset.nativeAction;
    button.disabled = true;
    try {
      if (action === 'pin') {
        const pinned = await desktopWindow.keepOnTop();
        pin.setAttribute('aria-pressed', String(pinned));
        notify(pinned ? '窗口已置顶' : '已取消置顶');
      } else if (action === 'data') {
        await desktopWindow.showData();
      } else {
        if (briefText && !window.confirm('切换来源会关闭当前交接稿。继续吗？')) return;
        if (action === 'workspace') await desktopWindow.chooseWorkspace();
        else if (action === 'recent') await desktopWindow.recentWorkspace(button.dataset.workspacePath);
        else await desktopWindow.switchMode(action);
        if ($('desktop-options').matches(':popover-open')) $('desktop-options').hidePopover();
      }
    } catch (error) { reportError(error); }
    finally { button.disabled = false; }
  });
  const runDesktopCommand = (action) => {
    if (action === 'refresh') refresh().catch(reportError);
    if (action === 'search' && !$('dialog').open) {
      showView('map');
      if (!panes.sessions) $('toggle-sessions').click();
      $('search').focus();
      $('search').select();
    }
  };
  desktopWindow.onCommand(runDesktopCommand);
  document.addEventListener('keydown', (event) => {
    if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.isComposing || $('dialog').open) return;
    const key = event.key.toLowerCase();
    if (key === 'f' || key === 'k' || key === 'r' || key === 'o') {
      event.preventDefault();
      if (key === 'o') desktopWindow.chooseWorkspace().catch(reportError);
      else runDesktopCommand(key === 'r' ? 'refresh' : 'search');
    }
  });
}
refresh().catch(reportError);

function canApplyRefresh() {
  const active = document.activeElement;
  const selection = window.getSelection();
  return !$('dialog').open && !graphControl.isDragging() && !changingLayout && !resizingPane &&
    (active === $('search') || !active?.matches('input:not([type=checkbox]), textarea, select, [contenteditable=true]')) &&
    !($('decision-text')?.value && view === 'overview') &&
    (selection?.isCollapsed !== false || !$('inspector').contains(selection.anchorNode));
}

function updateDesktopBadge() {
  const badge = $('mode-badge');
  badge.textContent = desktopSyncError ? '桌面同步待重试' : workspace.settings.syncMode === 'browse' ? '仅浏览' :
    (workspace.capabilities.nativeWrites ? 'Codex 同步' : '桌面只读');
  badge.classList.toggle('sync-error', Boolean(desktopSyncError));
  badge.title = (desktopSyncError ? desktopSyncError + '\n' : '') +
    (lastDesktopSync ? '上次读取 Codex 记录 ' + new Date(lastDesktopSync).toLocaleTimeString('zh-CN') + '\n' : '') +
    'Codex Synapse v' + workspace.version;
}

async function refreshDesktop() {
  if (workspace?.mode !== 'desktop' || document.hidden || desktopRefreshing ||
      !canApplyRefresh() || Date.now() - lastDesktopCheck < 900) return;
  lastDesktopCheck = Date.now();
  desktopRefreshing = true;
  try {
    await refresh({ quiet: true }).catch(() => {});
  } finally {
    desktopRefreshing = false;
  }
}
setInterval(refreshDesktop, 1000);
window.addEventListener('focus', refreshDesktop);
document.addEventListener('visibilitychange', refreshDesktop);
