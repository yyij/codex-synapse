import { randomUUID } from 'node:crypto';

const day = 86400000;
const recently = Date.now() - day;

const turn = (id, prompt, answer, tools = []) => ({
  id, prompt, answer, tools, status: 'completed', time: recently
});

const opening = turn('s1', '怎么把 Codex 的分支对话组织成地图？',
  '把一个工作区中的会话画成可交互的地图。\n\n每轮对话显示为一张卡片，追问沿着主线展开。用户也可以从历史卡片创建 Codex 原生会话分支，并点击分支继续。\n\n第一阶段先验证「读历史 → 拉分支 → 继续聊」。',
  [{ name: '查看协议说明', status: 'completed', detail: '已确认会话列表、历史轮次和原生 fork 的接口。' }]);
const protocol = turn('s2', '确定会话和分支的数据模型',
  '原生会话使用 threadId 标识，卡片使用 turnId。创建分支后记录父会话、父轮次及子会话 ID。\n\n工作区布局单独保存，可随时从会话历史重新投影。');
const fixtures = [
  {
    id: 'demo-main', name: '会话地图设计', source: 'demo', cwd: 'codex-synapse', updated: recently + 900000,
    turns: [
      opening, protocol,
      turn('s3', '实现本地画布，保留查看完整历史的能力', '画布用短预览加快打开，完整回答和工具输出在详情侧栏按需读取。\n\n优先实现搜索、平移、缩放和原生跳转。'),
      turn('s4', '同步工作区时如何处理已归档会话？', '默认只展示活跃会话，并提供归档视图。归档状态由会话提供方维护。')
    ]
  },
  {
    id: 'demo-context', name: '上下文与交接', source: 'demo', cwd: 'codex-synapse', updated: recently + 750000,
    parent: 'demo-main', anchor: { threadId: 'demo-main', turnId: 's2' },
    turns: [
      opening, protocol,
      turn('c1', '分支上下文如何继承和压缩？', '原生 fork 继承截至指定轮次的历史。各分支独立累积上下文。每条分支可以维护一份可编辑的重点摘要。')
    ]
  },
  {
    id: 'demo-perf', name: '性能与大图', source: 'demo', cwd: 'codex-synapse', updated: recently + 600000,
    parent: 'demo-main', anchor: { threadId: 'demo-main', turnId: 's1' },
    turns: [
      opening,
      turn('p1', '长历史和工具输出怎么按需渲染？', '地图只加载短预览和连线结构。按需请求当前选中轮次的正文，并让远离视野的卡片退出渲染。'),
      turn('p2', '用 800 轮历史验证读取和画布导航', '用合成数据验证首次打开、查看详情和切换工作区。测试目标包含大段工具输出。')
    ]
  }
];

export function demoProvider(store) {
  const list = () => store.read().demoThreads ?? structuredClone(fixtures);
  const change = (apply) => store.change((state) => {
    state.demoThreads ??= structuredClone(fixtures);
    return apply(state.demoThreads, state);
  });
  return {
    mode: 'demo',
    capabilities: { fork: true, archive: true, send: true, create: true, desktop: false },
    list,
    async detail(threadId, turnId) {
      return list().find((entry) => entry.id === threadId)?.turns.find((entry) => entry.id === turnId);
    },
    async fork(threadId, turnId) {
      return change((threads, state) => {
        const parent = threads.find((entry) => entry.id === threadId);
        const cut = parent?.turns.findIndex((entry) => entry.id === turnId) ?? -1;
        if (cut < 0 || parent.turns[cut].status !== 'completed') throw new Error('找不到已完成的分叉轮次');
        const id = 'demo-' + randomUUID();
        const anchor = { threadId, turnId };
        threads.push({
          id, name: parent.name + ' · 分支', source: 'demo', parent: threadId,
          anchor, cwd: parent.cwd, updated: Date.now(), turns: parent.turns.slice(0, cut + 1)
        });
        state.anchors[id] = anchor;
        return { id, anchor };
      });
    },
    async create(name, prompt) {
      return change((threads) => {
        const id = 'demo-' + randomUUID();
        const first = prompt ? turn(randomUUID(), prompt, '已收到这份交接材料。\n\n这是一条本地演示回复。') : null;
        threads.push({ id, name: name || '新会话', source: 'demo', cwd: 'codex-synapse', updated: Date.now(), turns: first ? [first] : [] });
        return { id };
      });
    },
    async send(threadId, prompt) {
      return change((threads) => {
        const session = threads.find((entry) => entry.id === threadId);
        if (!session || session.archived) throw new Error('此会话当前无法发送');
        const response = turn(randomUUID(), prompt, '已收到。你可以在画布上打开这条新卡片，或从这里再创建一个分支。\n\n这是一条本地演示回复。');
        response.time = Date.now();
        session.turns.push(response);
        session.updated = response.time;
        return { id: session.id, turnId: response.id };
      });
    },
    async archive(threadId, archived) {
      return change((threads) => {
        const session = threads.find((entry) => entry.id === threadId);
        if (!session) throw new Error('会话不存在');
        session.archived = archived;
        return { id: threadId };
      });
    }
  };
}
