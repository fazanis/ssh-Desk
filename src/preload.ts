import { contextBridge, ipcRenderer } from 'electron';
import type { Api, SessionEvent } from './shared';

const api: Api = {
  profiles: () => ipcRenderer.invoke('profiles'),
  serverFolders: () => ipcRenderer.invoke('server-folders'),
  addServerFolder: path => ipcRenderer.invoke('add-server-folder', path),
  moveProfile: (id, group) => ipcRenderer.invoke('move-profile', id, group),
  save: (...args) => ipcRenderer.invoke('save', ...args),
  remove: id => ipcRenderer.invoke('remove', id),
  key: () => ipcRenderer.invoke('key'),
  connect: (...args) => ipcRenderer.invoke('connect', ...args),
  close: id => ipcRenderer.invoke('close', id),
  input: (...args) => ipcRenderer.send('input', ...args),
  resize: (...args) => ipcRenderer.send('resize', ...args),
  list: (...args) => ipcRenderer.invoke('list', ...args),
  upload: (...args) => ipcRenderer.invoke('upload', ...args),
  download: (...args) => ipcRenderer.invoke('download', ...args),
  mkdir: (...args) => ipcRenderer.invoke('mkdir', ...args),
  rename: (...args) => ipcRenderer.invoke('rename', ...args),
  events: callback => ipcRenderer.on('session-event', (_event, data: SessionEvent) => callback(data)),
  driveToken: interactive => ipcRenderer.invoke('drive-token', interactive),
  webDavAccount: () => ipcRenderer.invoke('webdav-account'),
  webDavConnect: (...args) => ipcRenderer.invoke('webdav-connect', ...args),
  webDavDisconnect: () => ipcRenderer.invoke('webdav-disconnect'),
  webDavRequest: request => ipcRenderer.invoke('webdav-request', request),
  appVersion: () => ipcRenderer.invoke('app-version'),
  openRelease: () => ipcRenderer.invoke('open-release'),
};

contextBridge.exposeInMainWorld('sshDesk', api);
