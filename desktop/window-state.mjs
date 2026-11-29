export function intersectsWorkArea(bounds, displays) {
  if (!bounds || !['x', 'y', 'width', 'height'].every((key) => Number.isFinite(bounds[key])) ||
      bounds.width < 900 || bounds.height < 560 || bounds.width > 5500 || bounds.height > 4000) return false;
  return displays.some(({ workArea: area }) => {
    const width = Math.min(area.x + area.width, bounds.x + bounds.width) - Math.max(area.x, bounds.x);
    const top = bounds.y >= area.y && bounds.y <= area.y + area.height - 48;
    return top && width >= Math.min(460, area.width * .72);
  });
}

export function safeCodexLink(target) {
  try {
    const url = new URL(target);
    if (url.protocol !== 'codex:' || url.username || url.password || url.port || url.hash) return false;
    if (url.hostname === 'threads') {
      if (url.pathname === '/new') {
        return [...url.searchParams.keys()].every((key) => ['path', 'prompt'].includes(key)) && target.length < 5000;
      }
      return /^\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(url.pathname) && !url.search;
    }
    return url.hostname === 'plugins' && url.pathname === '/codex-synapse-desktop' &&
      [...url.searchParams.keys()].every((key) => key === 'marketplacePath');
  } catch {
    return false;
  }
}
