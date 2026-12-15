const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("bundledVideo", {
    size: () => ipcRenderer.invoke("video-size"),
    chunk: offset => ipcRenderer.invoke("video-chunk", offset)
});
