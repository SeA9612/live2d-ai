'use strict';
// 렌더러에 노출하는 최소 API. Node 기능은 직접 노출하지 않는다.
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Set();
ipcRenderer.on('bus:event', (_e, ev) => {
  for (const fn of listeners) {
    try { fn(ev); } catch (err) { console.error(err); }
  }
});

contextBridge.exposeInMainWorld('live2dai', {
  emit: (type, payload) => ipcRenderer.send('bus:emit', type, payload),
  on: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  rpc: (name, args) => ipcRenderer.invoke('rpc', name, args),
});
