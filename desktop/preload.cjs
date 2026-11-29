const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('synapseDesktop', {
  status: () => ipcRenderer.invoke('synapse:status'),
  chooseWorkspace: () => ipcRenderer.invoke('synapse:choose'),
  recentWorkspace: (workspace) => ipcRenderer.invoke('synapse:recent', workspace),
  switchMode: (mode) => ipcRenderer.invoke('synapse:mode', mode),
  keepOnTop: () => ipcRenderer.invoke('synapse:pin'),
  showData: () => ipcRenderer.invoke('synapse:data'),
  onCommand(callback) {
    const handler = (_event, action) => callback(action);
    ipcRenderer.on('synapse:command', handler);
    return () => ipcRenderer.removeListener('synapse:command', handler);
  }
});
