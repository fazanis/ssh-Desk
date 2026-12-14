import { reconcileProfiles, type SyncStorage } from './drive-sync';
import type { Api, WebDavAccount } from './shared';

export function davFiles(xml: string, address: string) {
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.documentElement.namespaceURI !== 'DAV:' || document.documentElement.localName !== 'multistatus') {
    throw new Error('Сервер не вернул список файлов WebDAV');
  }
  const collection = new URL('ssh-desk-sync-v1/', address);
  const profiles = new Set<string>();
  const folders = new Set<string>();
  for (const href of document.getElementsByTagNameNS('DAV:', 'href')) {
    const url = new URL(href.textContent?.trim() || '', collection);
    if (url.origin !== collection.origin || !url.pathname.startsWith(collection.pathname)) continue;
    const file = url.pathname.slice(collection.pathname.length);
    const match = /^(profiles|folders)-[a-f0-9-]{36}\.json$/.exec(file);
    if (match) (match[1] === 'profiles' ? profiles : folders).add(file);
  }
  return { profiles: [...profiles], folders: [...folders] };
}

export function syncWebDav(api: Api, account: WebDavAccount) {
  const storage: SyncStorage = {
    checkpoint: 'ssh-desk.webdav.v1:' + JSON.stringify([account.url, account.username]),
    list: async () => davFiles(await api.webDavRequest({ kind: 'list' }), account.url),
    read: async file => JSON.parse(await api.webDavRequest({ kind: 'read', file })),
    write: async (kind, data) => {
      const file = kind + '-' + crypto.randomUUID() + '.json';
      await api.webDavRequest({ kind: 'write', file, content: JSON.stringify(data) });
      return file;
    },
  };
  return reconcileProfiles(api, storage);
}
