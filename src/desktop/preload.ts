import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("mapleFlowDesktop", {
  chooseMediaFiles: (): Promise<string[]> => ipcRenderer.invoke("choose-media-files") as Promise<string[]>,
  chooseProjectOpen: (): Promise<string | null> => ipcRenderer.invoke("choose-project-open") as Promise<string | null>,
  chooseProjectSave: (defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke("choose-project-save", defaultPath) as Promise<string | null>,
  chooseExportSave: (defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke("choose-export-save", defaultPath) as Promise<string | null>
});
