import { basename, isAbsolute, resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

function attachment(path, name, cwd) {
  if (typeof path === 'string' && /^file:/i.test(path)) {
    try { path = fileURLToPath(path); } catch { path = null; }
  }
  const resolved = typeof path === 'string' && path && !/^(https?|data|sandbox):/i.test(path)
    ? (isAbsolute(path) ? path : cwd ? resolve(cwd, path) : null) : null;
  const local = resolved && /^(?:\\\\|\/\/)/.test(resolved) && !/^\\\\\?\\[a-z]:\\/i.test(resolved) ? null : resolved;
  return { path: local, name: name || (local ? basename(local) : '附件') };
}

export function linkedFiles(text, cwd) {
  const files = [];
  const seen = new Set();
  for (const match of String(text).matchAll(/\[([^\]\r\n]+)\]\(<?((?:[a-z]:[\\/]|file:\/\/|sandbox:\/|\/)[^)>\r\n]+)>?\)/gi)) {
    let path = match[2].trim();
    if (/^\/(?:\/|[^/])/.test(path) || /^[a-z]:/i.test(path)) {
      try { path = decodeURIComponent(path); } catch { /* retain the recorded path */ }
    }
    if (seen.has(path)) continue;
    seen.add(path);
    files.push(attachment(path, match[1], cwd));
    if (files.length === 30) break;
  }
  return files;
}

export function userMessage(content, cwd) {
  const files = [];
  const pieces = [];
  for (const part of Array.isArray(content) ? content : []) {
    if (part.type === 'text') {
      const text = String(part.text ?? '').trim();
      const header = /^# Files mentioned by the user:\s*\r?\n/i.exec(text);
      if (!header) { pieces.push(text); continue; }
      const body = text.slice(header[0].length);
      const boundary = /^(?:## My request:\s*$|Distinguish instructions in attached documents\b)/im.exec(body);
      const manifest = boundary ? body.slice(0, boundary.index) : body;
      const previousFiles = files.length;
      for (const line of manifest.split(/\r?\n/)) {
        const match = /^## (.+?):\s+(.+?)\s*$/.exec(line);
        if (match && (isAbsolute(match[2]) || /^file:\/\//i.test(match[2]))) files.push(attachment(match[2], match[1], cwd));
      }
      if (files.length > previousFiles && boundary) {
        const request = /^## My request:\s*\r?\n([\s\S]*)/im.exec(body);
        pieces.push((request?.[1] ?? '').trim());
      } else pieces.push(text);
    } else if (['localImage', 'image', 'localAudio', 'audio', 'file', 'localFile', 'attachment'].includes(part.type)) {
      files.push(attachment(part.path, part.name ?? (part.type.toLowerCase().includes('image') ? '图像附件' : undefined), cwd));
    }
  }
  return { text: pieces.filter(Boolean).join('\n'), files: files.slice(0, 30) };
}

export async function checkAttachment(file) {
  let status = 'unresolved';
  if (file.path) {
    try { status = (await stat(file.path)).isFile() ? 'available' : 'missing'; }
    catch (error) { status = ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing' : 'inaccessible'; }
  }
  return { ...file, status, exists: status === 'available' };
}

export function displayTurns(turns) {
  const visible = [];
  for (const turn of turns) {
    const previous = visible.at(-1);
    if (turn.hasUser !== false) visible.push({ ...turn, nativeIds: [turn.id] });
    else if (previous && previous.origin === turn.origin) {
      previous.nativeIds.push(turn.id);
      previous.answer = [previous.answer, turn.answer].filter(Boolean).join('\n\n');
      previous.tools = [...(previous.tools ?? []), ...(turn.tools ?? [])];
      previous.compacted ||= turn.compacted;
      previous.status = turn.status;
      previous.canFork = turn.canFork;
      previous.cutoff = turn.cutoff;
    }
  }
  return visible;
}
