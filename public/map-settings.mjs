export const colorOptions = {
  root: { label: '原生会话', default: '#7565e5' },
  branch: { label: '普通分支', default: '#268478' },
  side: { label: '临时对话', default: '#2563ab' },
  active: { label: '进行中', default: '#a65813' },
  compacted: { label: '上下文压缩', default: '#795691' }
};

export function mapSettings(value = {}) {
  const colors = Object.fromEntries(Object.entries(colorOptions).map(([key, setting]) => [
    key, typeof value.colors?.[key] === 'string' && /^#[a-f\d]{6}$/i.test(value.colors[key]) ? value.colors[key] : setting.default
  ]));
  return {
    snap: value.snap === true,
    differentiate: value.differentiate !== false,
    cardDragMode: value.cardDragMode === 'card' ? 'card' : 'grip',
    colors
  };
}
