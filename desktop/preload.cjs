const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('synapseDesktop', {
  status: () => ipcRenderer.invoke('synapse:status'),
  chooseWorkspace: () => ipcRenderer.invoke('synapse:choose'),
  chooseProjectFolder: () => ipcRenderer.invoke('synapse:project-folder'),
  recentWorkspace: (workspace) => ipcRenderer.invoke('synapse:recent', workspace),
  openProject: (workspace, id, thread) => ipcRenderer.invoke('synapse:project', workspace, id, thread),
  showAttachment: (thread, turn, message, file) => ipcRenderer.invoke('synapse:attachment', thread, turn, message, file),
  focusEditor: () => ipcRenderer.invoke('synapse:focus-editor'),
  setPanes: (state) => ipcRenderer.invoke('synapse:panes', state),
  switchMode: (mode) => ipcRenderer.invoke('synapse:mode', mode),
  keepOnTop: () => ipcRenderer.invoke('synapse:pin'),
  showData: () => ipcRenderer.invoke('synapse:data'),
  onCommand(callback) {
    const handler = (_event, action) => callback(action);
    ipcRenderer.on('synapse:command', handler);
    return () => ipcRenderer.removeListener('synapse:command', handler);
  }
});
