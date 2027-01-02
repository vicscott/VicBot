import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("vicbotDesktop", {
  isDesktop: true,
  platform: process.platform,
  arch: process.arch,
  getCoreStatus: () => ipcRenderer.invoke("vicbot:core-status"),
  returnHome: () => ipcRenderer.invoke("vicbot:return-home"),
  openInBrowser: (url) => ipcRenderer.invoke("vicbot:open-in-browser", url),
  openExternal: (url) => ipcRenderer.invoke("vicbot:open-external", url),
  openWorkspaceWindow: (url) => ipcRenderer.invoke("vicbot:open-workspace-window", url),
  restartCore: () => ipcRenderer.invoke("vicbot:restart-core"),
  setTitleBarTheme: (dark) => ipcRenderer.send("vicbot:theme", !!dark),
});
