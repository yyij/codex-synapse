import { mapSettings } from './map-settings.mjs';

const WIDTH = 224;
const HEIGHT = 148;
const STRIDE_X = 264;
const STRIDE_Y = 196;

export const nodeKey = (threadId, turnId) => threadId + ':' + (turnId ?? 'home');

export function buildGraph(threads, positions = {}, lanes = new Map()) {
  const nodes = [];
  const byKey = new Map();
  const byThread = new Map(threads.map((thread) => [thread.id, thread]));
  const visited = new Set();
  const rows = new Map();
  const edges = [];
  function place(thread) {
    if (visited.has(thread.id)) return;
    visited.add(thread.id);
    const parent = byThread.get(thread.parent);
    if (parent) place(parent);
    const anchor = thread.anchor ? findTurn(thread.anchor.threadId, thread.anchor.turnId) : null;
    const from = anchor ?? rows.get(parent?.id)?.at(-1);
    const column = from ? from.column + 1 : 0;
    if (!lanes.has(thread.id)) lanes.set(thread.id, lanes.size);
    const lane = lanes.get(thread.id);
    const turns = thread.turns.length ? thread.turns : [null];
    const items = turns.map((turn, index) => {
      const key = nodeKey(thread.id, turn?.id);
      const fixed = positions[key];
      const item = {
        key, thread, turn, lane, column: column + index,
        x: fixed?.x ?? (column + index) * STRIDE_X, y: fixed?.y ?? lane * STRIDE_Y
      };
      nodes.push(item);
      byKey.set(key, item);
      return item;
    });
    rows.set(thread.id, items);
    if (from) edges.push({ from: from.key, to: items[0].key, kind: thread.kind === 'side' ? 'side' : anchor ? 'branch' : 'unknown' });
    for (let index = 1; index < items.length; index++) {
      edges.push({ from: items[index - 1].key, to: items[index].key, kind: 'follow' });
    }
  }
  function findTurn(threadId, turnId, trail = new Set()) {
    if (trail.has(threadId)) return undefined;
    trail.add(threadId);
    const exact = byKey.get(nodeKey(threadId, turnId)) ?? rows.get(threadId)?.find((node) => node.turn?.nativeIds?.includes(turnId));
    if (exact) return exact;
    const prior = byThread.get(threadId)?.anchor;
    return prior ? findTurn(prior.threadId, turnId, trail) : undefined;
  }
  for (const thread of threads) place(thread);
  return { nodes, edges, byKey, rows, findTurn };
}

const make = (tag, className) => {
  const entry = document.createElement(tag);
  entry.className = className;
  return entry;
};

function cardLabel(tag, className, value) {
  const label = make(tag, className);
  label.dataset.cardLabel = value;
  label.setAttribute('aria-hidden', 'true');
  return label;
}

function makeCard(node) {
  const card = make('article', 'map-card');
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.dataset.key = node.key;
  card.dataset.kind = node.thread.kind ?? (node.thread.parent ? 'branch' : 'root');
  const meta = node.turn?.cardMeta ?? node.thread.cardMeta ?? {};
  if (meta.starred) card.classList.add('card-starred');
  if (meta.color) card.style.setProperty('--card-custom', meta.color);
  const top = make('span', 'card-top');
  const grip = cardLabel('span', 'card-grip', '⠿');
  grip.dataset.grip = 'true';
  grip.title = '拖动卡片';
  top.append(make('i', 'dot ' + (node.thread.parent ? 'teal' : 'indigo')),
    cardLabel('span', 'card-thread', node.thread.name), grip);
  const actions = make('span', 'card-actions');
  if (node.thread.canSend && !node.thread.archived && node.thread.status !== 'active') {
    const continueButton = make('button', 'card-action');
    continueButton.type = 'button'; continueButton.dataset.cardAction = 'continue';
    continueButton.dataset.cardLabel = '继续'; continueButton.setAttribute('aria-label', '继续会话'); continueButton.title = '继续会话';
    actions.append(continueButton);
  }
  if (node.turn?.canFork && node.thread.canFork && !node.thread.archived && node.thread.status !== 'active' && node.turn.status === 'completed') {
    const forkButton = make('button', 'card-action');
    forkButton.type = 'button'; forkButton.dataset.cardAction = 'fork';
    forkButton.dataset.cardLabel = '分支'; forkButton.setAttribute('aria-label', '从这里分支'); forkButton.title = '从这里分支';
    actions.append(forkButton);
  }
  if (actions.childElementCount) card.append(actions);
  const title = node.turn?.prompt || (node.turn ? '附件消息' : '等待下一轮');
  const excerpt = node.turn?.excerpt || (node.thread.anchor ? '已继承分叉点前的对话' : '发送消息后将在这里显示');
  const round = node.turn ? '第 ' + node.turn.number + ' 轮' : '会话';
  const foot = make('span', 'card-foot');
  const flags = [];
  if (card.dataset.kind === 'side') flags.push('临时对话');
  if (node.turn?.tools) flags.push(node.turn.tools + ' 个工具');
  if (node.turn?.supplements) flags.push('补充 ' + node.turn.supplements + ' 条');
  const status = make('span', 'card-flags');
  status.append(cardLabel('span', '', flags.join(' · ')));
  if (node.turn?.compacted) status.append(cardLabel('span', 'card-compacted', '已压缩'));
  if (node.turn?.status === 'inProgress') status.append(cardLabel('span', 'card-running', '进行中'));
  foot.append(cardLabel('b', '', round),
    status);
  card.setAttribute('aria-label', [node.thread.name, round, title, ...flags].join('，'));
  card.setAttribute('aria-description', excerpt);
  const prompt = cardLabel('span', 'card-title', title);
  const answer = cardLabel('span', 'card-excerpt', excerpt);
  top.querySelector('.card-thread').dataset.preview = 'thread';
  prompt.dataset.preview = 'prompt';
  answer.dataset.preview = 'answer';
  card.append(top, prompt, answer, foot);
  if (actions.childElementCount) {
    const bottom = make('button', 'card-action card-action-bottom');
    bottom.type = 'button'; bottom.dataset.cardAction = 'fork'; bottom.title = '从这里分支'; bottom.dataset.cardLabel = '↳ 分支'; bottom.setAttribute('aria-label', '从这里分支');
    if (!(node.turn?.canFork && node.thread.canFork && !node.thread.archived && node.thread.status !== 'active' && node.turn.status === 'completed')) bottom.hidden = true;
    card.append(bottom);
  }
  return card;
}

export function mountGraph(elements, callbacks) {
  const { viewport, stage, canvas, value, tooltip } = elements;
  let graph = { nodes: [], edges: [], byKey: new Map() };
  let visible = new Set();
  let selected = null;
  let mounted = new Map();
  let frame = 0;
  let scale = 1;
  let offset = { x: 0, y: 0 };
  let drag = null;
  let fitOnRender = true;
  let settings = mapSettings();
  let hover;
  let hoverTimer;
  const camera = () => ({ ...offset, scale });
  const color = (kind) => settings.differentiate ? settings.colors[kind] : '#758199';

  function clearPreview() {
    clearTimeout(hoverTimer);
    if (hover) hover.classList.remove('preview-scroll', 'preview-single');
    hover = null;
    tooltip.hidden = true;
  }

  stage.addEventListener('pointerover', (event) => {
    const label = event.target.closest('[data-preview]');
    if (!label || hover === label || event.pointerType === 'touch' || drag) return;
    clearPreview();
    hover = label;
    hoverTimer = setTimeout(async () => {
      if (hover !== label || !label.isConnected) return;
      label.style.setProperty('--preview-height', label.offsetHeight + 'px');
      label.classList.add('preview-single');
      const font = getComputedStyle(label);
      const context = canvas.getContext('2d');
      context.save();
      context.font = font.fontWeight + ' ' + font.fontSize + ' ' + font.fontFamily;
      const overflow = Math.max(label.scrollWidth, context.measureText(label.dataset.cardLabel).width) - label.clientWidth;
      context.restore();
      if (overflow > 1) {
        label.style.setProperty('--preview-shift', '-' + (overflow + 4) + 'px');
        label.classList.add('preview-scroll');
      } else label.classList.remove('preview-single');
      const type = label.dataset.preview;
      const heading = { thread: '会话标题', prompt: '用户提问', answer: 'Codex 回复' }[type];
      const show = (text) => {
        if (hover !== label || !label.isConnected) return;
        const bounds = label.getBoundingClientRect();
        tooltip.querySelector('strong').textContent = heading;
        tooltip.querySelector('p').textContent = text.slice(0, 1400);
        tooltip.hidden = false;
        tooltip.style.left = Math.max(8, Math.min(bounds.left, innerWidth - tooltip.offsetWidth - 10)) + 'px';
        tooltip.style.top = (bounds.bottom + tooltip.offsetHeight + 12 < innerHeight
          ? bounds.bottom + 8 : Math.max(6, bounds.top - tooltip.offsetHeight - 8)) + 'px';
      };
      show(label.dataset.cardLabel);
      const node = graph.byKey.get(label.closest('[data-key]').dataset.key);
      if (type !== 'thread' && node?.turn) {
        const text = await callbacks.preview?.(node, type).catch(() => '');
        if (text) show(text);
      }
    }, 340);
  });
  stage.addEventListener('click', (event) => {
    const action = event.target.closest('[data-card-action]')?.dataset.cardAction;
    if (!action) return;
    const card = event.target.closest('[data-key]');
    const node = card && graph.byKey.get(card.dataset.key);
    if (!node) return;
    event.preventDefault();
    event.stopPropagation();
    callbacks.cardAction?.(action, node);
  });
  stage.addEventListener('contextmenu', (event) => {
    const card = event.target.closest('[data-key]');
    const node = card && graph.byKey.get(card.dataset.key);
    if (!node) return;
    event.preventDefault();
    callbacks.contextMenu?.(node, event.clientX, event.clientY);
  });
  stage.addEventListener('pointerout', (event) => {
    if (hover?.contains(event.target) && !hover.contains(event.relatedTarget)) clearPreview();
  });

  const draw = () => {
    frame = 0;
    if (!viewport.clientWidth || !viewport.clientHeight) return;
    const w = viewport.clientWidth;
    const h = viewport.clientHeight;
    const ratio = devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
      canvas.style.width = w + 'px';
      canvas.style.height = h + 'px';
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.translate(offset.x, offset.y);
    ctx.scale(scale, scale);
    for (const edge of graph.edges) {
      if (!visible.has(edge.from) || !visible.has(edge.to)) continue;
      const a = graph.byKey.get(edge.from);
      const b = graph.byKey.get(edge.to);
      const sx = a.x + WIDTH;
      const sy = a.y + HEIGHT / 2;
      const tx = b.x;
      const ty = b.y + HEIGHT / 2;
      if (Math.max(sx, tx) * scale + offset.x < -80 || Math.min(sx, tx) * scale + offset.x > w + 80 ||
          Math.max(sy, ty) * scale + offset.y < -80 || Math.min(sy, ty) * scale + offset.y > h + 80) continue;
      const ease = Math.min(135, Math.max(24, (tx - sx) * 0.55));
      const highlight = edge.to === selected || edge.from === selected;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.bezierCurveTo(sx + ease, sy, tx - ease, ty, tx, ty);
      ctx.strokeStyle = edge.kind === 'side' ? color('side') : edge.kind === 'branch' ? color('branch') : highlight ? '#8273e7' : '#aab8d6';
      ctx.lineWidth = highlight ? 2.1 : 1.5;
      ctx.setLineDash(edge.kind === 'unknown' || edge.kind === 'side' ? [5, 5] : []);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(tx - 6, ty - 4);
      ctx.lineTo(tx, ty);
      ctx.lineTo(tx - 6, ty + 4);
      ctx.stroke();
    }
    stage.style.transform = 'translate(' + offset.x + 'px,' + offset.y + 'px) scale(' + scale + ')';
    const grid = (settings.snap ? 20 * scale : 20);
    viewport.style.backgroundSize = grid + 'px ' + grid + 'px';
    viewport.style.backgroundPosition = (offset.x % grid) + 'px ' + (offset.y % grid) + 'px';
    value.value = Math.round(scale * 100) + '%';
    for (const node of graph.nodes) {
      let card = mounted.get(node.key);
      const inView = visible.has(node.key) &&
        node.x * scale + offset.x < w + 120 && (node.x + WIDTH) * scale + offset.x > -120 &&
        node.y * scale + offset.y < h + 100 && (node.y + HEIGHT) * scale + offset.y > -100;
      if (!inView) {
        if (card && card !== document.activeElement) {
          card.remove();
          mounted.delete(node.key);
        }
        continue;
      }
      if (!card) {
        card = makeCard(node);
        mounted.set(node.key, card);
        stage.append(card);
      }
      card.classList.toggle('selected', selected === node.key);
      card.setAttribute('aria-pressed', selected === node.key ? 'true' : 'false');
      card.style.transform = 'translate(' + node.x + 'px,' + node.y + 'px)';
    }
  };
  const queue = () => { if (!frame) frame = requestAnimationFrame(draw); };
  const zoom = (factor, atX = viewport.clientWidth / 2, atY = viewport.clientHeight / 2) => {
    const before = camera();
    const target = Math.max(.22, Math.min(2.5, scale * factor));
    const ratio = target / scale;
    offset = { x: atX - (atX - offset.x) * ratio, y: atY - (atY - offset.y) * ratio };
    scale = target;
    queue();
    callbacks.viewChanged(before);
  };
  function fit(record = false) {
    const before = camera();
    const items = graph.nodes.filter((node) => visible.has(node.key));
    if (!items.length || !viewport.clientWidth) return;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const node of items) {
      left = Math.min(left, node.x);
      top = Math.min(top, node.y);
      right = Math.max(right, node.x + WIDTH);
      bottom = Math.max(bottom, node.y + HEIGHT);
    }
    scale = Math.max(.22, Math.min(1, (viewport.clientWidth - 68) / (right - left), (viewport.clientHeight - 98) / (bottom - top)));
    offset = {
      x: Math.max(30, (viewport.clientWidth - (right - left) * scale) / 2) - left * scale,
      y: Math.max(32, (viewport.clientHeight - (bottom - top) * scale) / 2 - 14) - top * scale
    };
    fitOnRender = false;
    queue();
    callbacks.viewChanged(record ? before : null);
  }
  function readable(key) {
    if (viewport.clientWidth < 570 && scale < .76) {
      scale = .88;
      center(key);
    }
  }
  function center(key, minScale = 0) {
    const item = graph.byKey.get(key);
    if (!item) return;
    scale = Math.max(scale, minScale);
    offset = {
      x: viewport.clientWidth / 2 - (item.x + WIDTH / 2) * scale,
      y: viewport.clientHeight / 2 - (item.y + HEIGHT / 2) * scale
    };
    queue();
    callbacks.viewChanged();
  }
  viewport.addEventListener('click', (event) => {
    // Pointer clicks are handled by the captured gesture. Buttons still support keyboard activation.
    if (event.detail !== 0) return;
    const key = event.target.closest('[data-key]')?.dataset.key;
    if (key) callbacks.pick(key);
  });
  viewport.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 && event.button !== 1) return;
    if (drag || !event.isPrimary || event.target.closest('.map-controls, .map-legend')) return;
    clearPreview();
    event.preventDefault();
    window.getSelection()?.removeAllRanges();
    const card = event.target.closest('[data-key]');
    const key = event.button === 0 ? card?.dataset.key : undefined;
    const draggableCard = event.target.closest('.map-card') &&
      !event.target.closest('.card-actions, .card-action');
    const node = key && (event.target.closest('[data-grip]') ||
      (settings.cardDragMode === 'card' && draggableCard)) ? graph.byKey.get(key) : null;
    drag = { id: event.pointerId, clientX: event.clientX, clientY: event.clientY,
      original: node ? { x: node.x, y: node.y } : { ...offset }, key, node, moved: false };
    viewport.setPointerCapture(event.pointerId);
    (key ? card : viewport).focus({ preventScroll: true });
  });
  const moveDrag = (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.clientX, dy = event.clientY - drag.clientY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    viewport.classList.add('dragging');
    if (drag.node) {
      const x = drag.original.x + dx / scale;
      const y = drag.original.y + dy / scale;
      drag.node.x = settings.snap ? Math.round(x / 20) * 20 : x;
      drag.node.y = settings.snap ? Math.round(y / 20) * 20 : y;
    } else {
      offset = { x: drag.original.x + dx, y: drag.original.y + dy };
    }
    queue();
  };
  viewport.addEventListener('pointermove', moveDrag);
  const endDrag = (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    const complete = event.type === 'pointerup';
    if (complete) moveDrag(event);
    const { moved, node, original, key } = drag;
    drag = null;
    viewport.classList.remove('dragging');
    if (moved && node) {
      if (complete) callbacks.move(node);
      else Object.assign(node, original);
    } else if (moved) {
      if (complete) callbacks.viewChanged({ ...original, scale });
      else offset = original;
    } else if (complete && key) {
      callbacks.pick(key);
    }
    queue();
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);
  viewport.addEventListener('lostpointercapture', endDrag);
  for (const type of ['contextmenu', 'dragover', 'drop']) {
    viewport.addEventListener(type, (event) => event.preventDefault());
  }
  viewport.addEventListener('wheel', (event) => {
    if (event.target.closest('.map-controls')) return;
    event.preventDefault();
    clearPreview();
    const factor = event.deltaMode === 1 ? 14 : event.deltaMode === 2 ? viewport.clientHeight : 1;
    if (event.ctrlKey || event.metaKey) {
      const rect = viewport.getBoundingClientRect();
      zoom(Math.exp(-event.deltaY * factor * .0015), event.clientX - rect.left, event.clientY - rect.top);
    } else {
      const before = camera();
      offset.x -= (event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX) * factor;
      offset.y -= (event.shiftKey ? 0 : event.deltaY) * factor;
      queue();
      callbacks.viewChanged(before);
    }
  }, { passive: false });
  viewport.addEventListener('keydown', (event) => {
    const focusedCard = event.target.closest?.('.map-card');
    if (focusedCard && !event.ctrlKey && !event.metaKey && !event.altKey &&
        (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      callbacks.pick(focusedCard.dataset.key);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      window.getSelection()?.removeAllRanges();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const before = camera();
    if (event.key === '+' || event.key === '=') { event.preventDefault(); zoom(1.15); return; }
    if (event.key === '-') { event.preventDefault(); zoom(1 / 1.15); return; }
    if (event.key === '0') { event.preventDefault(); fit(true); return; }
    if (event.key === 'f' && selected) { event.preventDefault(); callbacks.locate(); return; }
    if (event.key === 'ArrowRight') offset.x -= 45;
    else if (event.key === 'ArrowLeft') offset.x += 45;
    else if (event.key === 'ArrowDown') offset.y -= 45;
    else if (event.key === 'ArrowUp') offset.y += 45;
    else return;
    event.preventDefault();
    queue();
    callbacks.viewChanged(before);
  });
  new ResizeObserver(() => { if (fitOnRender) fit(); queue(); }).observe(viewport);
  return {
    fit, center, readable, zoom,
    getCamera: camera,
    setSettings(value) {
      settings = mapSettings(value);
      for (const kind of Object.keys(settings.colors)) viewport.style.setProperty('--map-' + kind, color(kind));
      queue();
    },
    isDragging() { return drag !== null; },
    restoreCamera(camera) {
      scale = camera.scale;
      offset = { x: camera.x, y: camera.y };
      fitOnRender = false;
      queue();
    },
    select(key) { selected = key; queue(); },
    update(tree, keys) {
      if (tree !== graph) {
        clearPreview();
        stage.replaceChildren();
        mounted = new Map();
      }
      graph = tree;
      visible = keys;
      if (fitOnRender) fit();
      queue();
    }
  };
}
