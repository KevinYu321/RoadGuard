const { contextBridge, ipcRenderer } = require('electron');

// Keep renderer privileges minimal. Future native desktop features belong here.
contextBridge.exposeInMainWorld('roadguardDesktop', Object.freeze({
  isElectron: true,
  chooseVideo: (language) => ipcRenderer.invoke('roadguard:choose-video', language),
}));
