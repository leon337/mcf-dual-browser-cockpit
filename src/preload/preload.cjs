const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cockpit', {
  discovery: {
    getCatalog: () => ipcRenderer.invoke('control:catalog'),
    copyCatalog: () => ipcRenderer.invoke('control:copy-catalog'),
  },
  layout: {
    setSplit: (ratio) => ipcRenderer.invoke('layout:set-split', ratio),
    preset: (preset) => ipcRenderer.invoke('layout:preset', preset),
    setMode: (mode) => ipcRenderer.invoke('layout:set-mode', mode),
    setStageMode: (mode) => ipcRenderer.invoke('layout:set-stage-mode', mode),
    setGridProportions: (input) => ipcRenderer.invoke('layout:set-grid-proportions', input),
  },
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    maximizeToggle: () => ipcRenderer.invoke('window:maximize-toggle'),
    close: () => ipcRenderer.invoke('window:close'),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    save: (settings) => ipcRenderer.invoke('settings:save', settings),
  },
  browser: {
    navigate: (pane, input) => ipcRenderer.invoke('browser:navigate', pane, input),
    action: (pane, action) => ipcRenderer.invoke('browser:action', pane, action),
    openExternal: (pane) => ipcRenderer.invoke('browser:open-external', pane),
    getStates: () => ipcRenderer.invoke('browser:get-states'),
    createPane: (input) => ipcRenderer.invoke('pane:create', input),
    closePane: (paneId) => ipcRenderer.invoke('pane:close', paneId),
    suspendPane: (paneId) => ipcRenderer.invoke('pane:suspend', paneId),
    resumePane: (paneId) => ipcRenderer.invoke('pane:resume', paneId),
    focusPane: (paneId) => ipcRenderer.invoke('pane:focus', paneId),
    pinPane: (paneId) => ipcRenderer.invoke('pane:pin', paneId),
    maximizePane: (paneId) => ipcRenderer.invoke('pane:maximize', paneId),
    zoomPane: (paneId, action) => ipcRenderer.invoke('pane:zoom', paneId, action),
    onState: (listener) => {
      const wrapped = (_event, payload) => listener(payload);
      ipcRenderer.on('browser:state', wrapped);
      return () => ipcRenderer.removeListener('browser:state', wrapped);
    },
  },
  workspace: {
    capture: () => ipcRenderer.invoke('workspace:capture'),
  },
  bridge: {
    pause: () => ipcRenderer.invoke('bridge:pause'),
    takeover: (owner) => ipcRenderer.invoke('bridge:takeover', owner),
    toggle: () => ipcRenderer.invoke('bridge:toggle'),
    getState: () => ipcRenderer.invoke('bridge:get-state'),
    getObservability: () => ipcRenderer.invoke('bridge:get-observability'),
    copyToken: () => ipcRenderer.invoke('bridge:copy-token'),
    onEvent: (listener) => {
      const wrapped = (_event, payload) => listener(payload);
      ipcRenderer.on('bridge:event', wrapped);
      return () => ipcRenderer.removeListener('bridge:event', wrapped);
    },
  },
});
