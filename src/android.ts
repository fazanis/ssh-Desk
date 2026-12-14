import type { Api, SessionEvent } from './shared';

type AndroidEvent = SessionEvent | { kind: 'data'; id: string; base64: string };
type BridgeWindow = Window & {
  androidSshDesk?: { invoke(id: number, method: string, args: string): void };
  sshDesk?: Api;
  androidSshDeskReply?: (id: number, error: string | null, data: unknown) => void;
  androidSshDeskEvent?: (event: AndroidEvent) => void;
};

const bridgeWindow = window as BridgeWindow;
const native = bridgeWindow.androidSshDesk;

if (native) {
  let sequence = 0;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const invoke = <T>(method: string, ...args: unknown[]) => new Promise<T>((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve: value => resolve(value as T), reject });
    try {
      native.invoke(id, method, JSON.stringify(args));
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
  bridgeWindow.androidSshDeskReply = (id, error, data) => {
    const request = pending.get(id);
    pending.delete(id);
    if (error) request?.reject(new Error(error));
    else request?.resolve(data);
  };
  bridgeWindow.sshDesk = {
    profiles: () => invoke('profiles'),
    serverFolders: () => invoke('server-folders'),
    addServerFolder: path => invoke('add-server-folder', path),
    moveProfile: (id, group) => invoke('move-profile', id, group),
    save: (...args) => invoke('save', ...args),
    remove: id => invoke('remove', id),
    key: () => invoke('key'),
    connect: (...args) => invoke('connect', ...args),
    close: id => invoke('close', id),
    input: (...args) => { void invoke('input', ...args).catch(() => {}); },
    resize: (...args) => { void invoke('resize', ...args).catch(() => {}); },
    list: (...args) => invoke('list', ...args),
    upload: (...args) => invoke('upload', ...args),
    download: (...args) => invoke('download', ...args),
    mkdir: (...args) => invoke('mkdir', ...args),
    rename: (...args) => invoke('rename', ...args),
    driveToken: interactive => invoke('drive-token', interactive),
    webDavAccount: () => invoke('webdav-account'),
    webDavConnect: (...args) => invoke('webdav-connect', ...args),
    webDavDisconnect: () => invoke('webdav-disconnect'),
    webDavRequest: request => invoke('webdav-request', request),
    appVersion: () => invoke('app-version'),
    openRelease: () => invoke('open-release'),
    events: callback => {
      bridgeWindow.androidSshDeskEvent = event => {
        if ('base64' in event) {
          callback({ kind: 'data', id: event.id, data: Uint8Array.from(atob(event.base64), char => char.charCodeAt(0)) });
        } else {
          callback(event);
        }
      };
    },
  };
  document.documentElement.classList.add('android');
}
