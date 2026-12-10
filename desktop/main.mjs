import { app, BrowserWindow, dialog, ipcMain, Menu, screen, shell } from 'electron';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { projectDirectory } from '../server/store.mjs';
import { intersectsWorkArea, safeCodexLink } from './window-state.mjs';

const assets = dirname(fileURLToPath(import.meta.url));
const codeRoot = resolve(assets, '..');
const executableFolder = dirname(process.execPath);
const topBar = { color: '#fbfcff', symbolColor: '#35405b', height: 54 };
const modes = new Set(['desktop', 'demo', 'isolated']);
const read = (path) => {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
};

function readOptions() {
  const argv = process.argv.slice(app.isPackaged ? 1 : 2);
  const value = (key) => {
    const index = argv.indexOf('--' + key);
    return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : undefined;
  };
  return { mode: value('mode'), workspace: value('workspace'), dataRoot: value('data-root') };
}

function dataRootFor(options) {
  if (options.dataRoot) return realpathSync(resolve(options.dataRoot));
  if (!app.isPackaged) return realpathSync(codeRoot);
  const pointer = read(join(codeRoot, 'project-location.json'));
  if (pointer?.relative) {
    const candidate = resolve(executableFolder, pointer.relative);
    if (existsSync(join(candidate, 'server/main.mjs')) &&
        read(join(candidate, 'package.json'))?.name === 'codex-synapse') return realpathSync(candidate);
  }
  return realpathSync(executableFolder);
}

function windowDirectory(root, parts) {
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try { mkdirSync(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (relative(current, realpathSync(current))) throw new Error('窗口数据目录必须位于项目内');
  }
  return current;
}

const options = readOptions();
app.setName('Codex Synapse');
app.setAppUserModelId('CodexSynapse.Windows');
boot().catch((error) => {
  console.error(error.stack ?? error.message);
  dialog.showErrorBox('Codex Synapse 未能启动', error.message);
  app.exit(1);
});

async function boot() {
  const root = dataRootFor(options);
  const runtime = windowDirectory(root, ['.runtime', 'windows-app']);
  const profile = windowDirectory(root, ['.runtime', 'windows-app', 'profile']);
  const temp = windowDirectory(root, ['.runtime', 'windows-app', 'temp']);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setPath('crashDumps', temp);
  app.setPath('temp', temp);
  app.setAppLogsPath(runtime);
  app.commandLine.appendSwitch('no-proxy-server');
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

  if (!app.requestSingleInstanceLock({ mode: options.mode, workspace: options.workspace })) {
    app.quit();
    return;
  }

  const preferencesFile = join(runtime, 'window.json');
  const connectionFile = join(runtime, 'connection.json');
  const saved = read(preferencesFile) ?? {};
  const store = (path, data) => {
    const staging = path + '.tmp';
    writeFileSync(staging, JSON.stringify(data, null, 2) + '\n');
    renameSync(staging, path);
  };
  const shellPage = pathToFileURL(join(assets, 'opening.html')).href;
  const desktopHome = process.env.SYNAPSE_DESKTOP_HOME || join(homedir(), '.codex');
  let nativeWriter;
  const preferred = modes.has(saved.mode) ? saved.mode : existsSync(join(desktopHome, 'state_5.sqlite')) ? 'desktop' : 'demo';
  let connection;
  let window;
  let quitting = false;
  let pending = Promise.resolve();
  let lastDesktop = {
    workspace: options.workspace ?? saved.workspace ?? root,
    projectId: options.workspace ? null : saved.projectId,
    projectScopedData: !options.workspace && saved.projectScopedData
  };
  let recentWorkspaces = Array.isArray(saved.recentWorkspaces)
    ? saved.recentWorkspaces.filter((path) => typeof path === 'string' && existsSync(path)).slice(0, 5) : [];
  let panes = { projects: saved.panes?.projects === true, sessions: saved.panes?.sessions !== false };
  let boundsTimer;
  let pendingRequest;

  function persistWindow() {
    if (!window || window.isDestroyed()) return;
    try {
      store(preferencesFile, {
        bounds: window.getNormalBounds(), maximized: window.isMaximized(), pinned: window.isAlwaysOnTop(),
        mode: connection?.mode ?? preferred, workspace: lastDesktop.workspace, projectId: lastDesktop.projectId,
        projectScopedData: lastDesktop.projectScopedData, recentWorkspaces, panes
      });
    } catch (error) { console.error('Unable to save the Synapse window:', error.message); }
  }

  function setConnection(request) {
    const task = pending.then(async () => {
      if (quitting) return false;
      if (!modes.has(request.mode)) throw new Error('请选择有效的会话源');
      const workspace = request.mode === 'desktop' ? realpathSync(request.workspace ?? lastDesktop.workspace) : root;
      const projectId = request.mode === 'desktop' ? request.projectId ?? (request.workspace ? null : lastDesktop.projectId) : null;
      const projectScopedData = Boolean(projectId && (request.projectScopedData ?? lastDesktop.projectScopedData));
      if (connection?.mode === request.mode && connection?.workspace === workspace && connection?.projectId === projectId) return false;
      const original = connection;
      const { start } = await import('../server/main.mjs');
      if (request.mode === 'desktop' && !nativeWriter) {
        const { createDesktopWriter } = await import('../server/desktop-writer.mjs');
        nativeWriter = await createDesktopWriter(root, {
          home: desktopHome, executable: process.env.SYNAPSE_CODEX, socket: process.env.SYNAPSE_CODEX_SOCKET
        });
      }
      const open = await start({
        rootDirectory: root, mode: request.mode, port: 0, workspaceDirectory: workspace, nativeDesktop: true,
        desktopHome, model: process.env.SYNAPSE_MODEL, executable: process.env.SYNAPSE_CODEX,
        nativeWriter: request.mode === 'desktop' ? nativeWriter : undefined, projectId, projectScopedData
      });
      connection = { ...open, mode: request.mode, workspace, projectId };
      try {
        const url = new URL(open.url);
        if (request.thread) url.searchParams.set('thread', request.thread);
        await window.loadURL(url.href);
      } catch (error) {
        connection = original;
        await open.close();
        throw error;
      }
      if (request.mode === 'desktop') {
        lastDesktop = { workspace, projectId, projectScopedData };
        recentWorkspaces = [workspace, ...recentWorkspaces.filter((entry) => entry !== workspace)].slice(0, 5);
      }
      store(connectionFile, { url: open.url, mode: request.mode, workspace, pid: process.pid, version: app.getVersion() });
      persistWindow();
      await original?.close();
      return true;
    });
    pending = task.catch(() => {});
    return task;
  }

  const chooseWorkspace = async () => {
    const dialogResult = await dialog.showOpenDialog(window, {
      title: '选择 Codex 工作目录', defaultPath: lastDesktop.workspace, buttonLabel: '打开工作区', properties: ['openDirectory']
    });
    if (dialogResult.canceled || !dialogResult.filePaths[0]) return false;
    return setConnection({ mode: 'desktop', workspace: dialogResult.filePaths[0] });
  };
  const invoke = (name, action) => ipcMain.handle('synapse:' + name, (event, ...args) => {
    const sender = event.senderFrame;
    if (!window || event.sender !== window.webContents || !sender ||
        (sender.url !== shellPage && (!connection || new URL(sender.url).origin !== connection.url))) {
      throw new Error('此页面无法控制 Synapse 窗口');
    }
    return action(...args);
  });
  invoke('status', () => ({
    mode: connection?.mode ?? preferred, workspace: connection?.workspace ?? root,
    version: app.getVersion(), pinned: Boolean(window?.isAlwaysOnTop()), visible: Boolean(window?.isVisible()),
    url: connection?.url ?? null, recentWorkspaces, panes, projectId: connection?.projectId ?? null
  }));
  invoke('choose', chooseWorkspace);
  invoke('project-folder', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: '选择项目文件夹', defaultPath: connection?.workspace, buttonLabel: '使用此文件夹', properties: ['openDirectory']
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  invoke('recent', (workspace) => {
    if (!recentWorkspaces.includes(workspace)) throw new Error('无法打开这个最近工作区');
    return setConnection({ mode: 'desktop', ...(workspace === lastDesktop.workspace ? {} : { workspace }) });
  });
  invoke('mode', (mode) => setConnection({ mode }));
  invoke('panes', (state) => {
    if (typeof state?.projects !== 'boolean' || typeof state?.sessions !== 'boolean') throw new Error('侧栏设置无效');
    panes = { projects: state.projects, sessions: state.sessions };
    persistWindow();
  });
  invoke('project', async (workspace, id, thread) => {
    const projects = await connection?.catalog?.();
    const project = projects?.find((entry) => entry.id === (id ?? null) && entry.roots.includes(workspace));
    if (!project || (thread && !project.threads.some((entry) => entry.id === thread))) {
      throw new Error('未在 Codex 的本机工作区中找到此项目或会话');
    }
    const path = realpathSync(workspace);
    const sharesRoot = projects.filter((entry) => entry.roots.some((root) => {
      try { return relative(path, realpathSync(root)) === ''; } catch { return false; }
    })).length > 1;
    return setConnection({ mode: 'desktop', workspace, projectId: project.id, projectScopedData: sharesRoot, thread });
  });
  invoke('attachment', async (thread, turn, message, file) => {
    if (!connection || window.webContents.getURL() === shellPage) throw new Error('当前未连接工作区');
    const path = await connection.attachmentPath(thread, turn, message, file);
    shell.showItemInFolder(path);
  });
  invoke('focus-editor', () => {
    if (window.isVisible() && window.isFocused()) window.webContents.focus();
  });
  invoke('pin', () => {
    window.setAlwaysOnTop(!window.isAlwaysOnTop());
    persistWindow();
    return window.isAlwaysOnTop();
  });
  invoke('data', async () => {
    const data = await projectDirectory(root, '.synapse');
    const error = await shell.openPath(data);
    if (error) throw new Error(error);
  });

  app.on('second-instance', (_event, _argv, _cwd, request) => {
    if (!window) { pendingRequest = request; return; }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (request?.mode || request?.workspace) {
      setConnection({ mode: request.mode ?? 'desktop', workspace: request.workspace })
        .catch((error) => dialog.showErrorBox('无法打开工作区', error.message));
    }
  });

  await app.whenReady();
  Menu.setApplicationMenu(null);
  const display = screen.getPrimaryDisplay().workAreaSize;
  const bounds = intersectsWorkArea(saved.bounds, screen.getAllDisplays()) ? saved.bounds :
    { width: Math.min(display.width, 1440), height: Math.min(display.height, 920) };
  window = new BrowserWindow({
    ...bounds, minWidth: 940, minHeight: 610, title: 'Codex Synapse', show: false,
    backgroundColor: '#f8faff', icon: join(assets, 'app-icon.ico'),
    titleBarStyle: 'hidden', titleBarOverlay: topBar,
    webPreferences: {
      preload: join(assets, 'preload.cjs'), contextIsolation: true, nodeIntegration: false,
      sandbox: true, spellcheck: false, devTools: !app.isPackaged
    }
  });
  const openExternal = (url) => {
    if (safeCodexLink(url)) shell.openExternal(url).catch((error) => dialog.showErrorBox('无法打开 Codex', error.message));
  };
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (url === shellPage || (connection && url === connection.url + '/')) return;
    event.preventDefault();
    openExternal(url);
  });
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  const session = window.webContents.session;
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const trusted = contents === window.webContents && connection &&
      details.requestingUrl?.startsWith(connection.url + '/');
    callback(Boolean(trusted && ['clipboard-sanitized-write', 'clipboard-read'].includes(permission)));
  });
  window.on('ready-to-show', () => {
    if (saved.maximized) window.maximize();
    if (saved.pinned) window.setAlwaysOnTop(true);
    window.show();
  });
  window.on('focus', () => window.webContents.focus());
  const saveSoon = () => { clearTimeout(boundsTimer); boundsTimer = setTimeout(persistWindow, 180); };
  for (const event of ['resize', 'move', 'maximize', 'unmaximize']) window.on(event, saveSoon);
  window.on('close', () => { clearTimeout(boundsTimer); persistWindow(); });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    pending.finally(async () => {
      try {
        await connection?.close();
        await nativeWriter?.close();
        store(connectionFile, { stopped: true, pid: process.pid });
      } finally { app.quit(); }
    });
  });
  await window.loadFile(join(assets, 'opening.html'));
  const mode = pendingRequest?.mode ?? options.mode ?? (options.workspace ? 'desktop' : preferred);
  try {
    const workspace = pendingRequest?.workspace ?? options.workspace;
    await setConnection({ mode, ...(workspace ? { workspace } : {}) });
  } catch (error) {
    window.webContents.send('synapse:command', { error: error.message });
  }
}
