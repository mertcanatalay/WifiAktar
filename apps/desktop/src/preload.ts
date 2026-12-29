import { contextBridge, ipcRenderer, webUtils } from 'electron';

const api = {
  view: () => ipcRenderer.invoke('view'),
  onView: (fn: (v: unknown) => void) => { ipcRenderer.on('view', (_e, v) => fn(v)); },
  pick: (deviceId: string): Promise<string[]> => ipcRenderer.invoke('pick', deviceId),
  sendDropped: (deviceId: string, files: File[]): Promise<string[]> =>
    ipcRenderer.invoke('send', deviceId, files.map((f) => webUtils.getPathForFile(f))),
  cancel: (id: string) => ipcRenderer.invoke('cancel', id),
  clear: () => ipcRenderer.invoke('clear'),
  remove: (id: string) => ipcRenderer.invoke('remove', id),
  copyLink: () => ipcRenderer.invoke('copy-link'),
  openFolder: () => ipcRenderer.invoke('open-folder'),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  reveal: (id: string) => ipcRenderer.invoke('reveal', id),
};
export type Api = typeof api;
contextBridge.exposeInMainWorld('aktar', api);
