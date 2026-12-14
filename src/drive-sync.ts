import { normalizeGroup, type Api, type Profile } from './shared';

type PortableProfile = Omit<Profile, 'key' | 'hasSecret'>;
type Change = { id: string; clock: number; device: string; profile: PortableProfile | null };
type Checkpoint = { device: string; profiles: PortableProfile[] };
const checkpointKey = 'ssh-desk.drive.v1';
const fileName = 'ssh-desk-profile-changes-v1.json';
const foldersFileName = 'ssh-desk-server-folders-v1.json';
const endpoint = 'https://www.googleapis.com';
const downloaded = new Map<string, Change[]>();
const downloadedFolders = new Map<string, string[]>();

export interface SyncStorage {
  checkpoint: string;
  list(): Promise<{ profiles: string[]; folders: string[] }>;
  read(id: string): Promise<unknown>;
  write(kind: 'profiles' | 'folders', data: unknown): Promise<string>;
}

function portable({ id, name, host, port, user, folder, group, auth }: PortableProfile): PortableProfile {
  return { id, name, host, port, user, folder, group: normalizeGroup(group), auth: auth ?? 'password' };
}

function equal(left?: PortableProfile | null, right?: PortableProfile | null) {
  return JSON.stringify(left ? portable(left) : null) === JSON.stringify(right ? portable(right) : null);
}

function validProfile(profile: PortableProfile) {
  return typeof profile.id === 'string' && profile.id.length > 0 && profile.id.length <= 80 &&
    typeof profile.name === 'string' && profile.name.length <= 120 &&
    typeof profile.host === 'string' && profile.host.length > 0 && profile.host.length <= 253 &&
    typeof profile.user === 'string' && profile.user.length > 0 && profile.user.length <= 128 &&
    typeof profile.folder === 'string' && profile.folder.length <= 4096 &&
    (profile.group === undefined || (typeof profile.group === 'string' && normalizeGroup(profile.group) === profile.group)) &&
    (profile.auth === undefined || profile.auth === 'key' || profile.auth === 'password') &&
    Number.isInteger(profile.port) && profile.port > 0 && profile.port <= 65535;
}

export async function syncProfiles(api: Api, token: string, storage: Storage = localStorage) {
  const headers = { Authorization: 'Bearer ' + token };

  async function drive(path: string, init?: RequestInit) {
    const response = await fetch(endpoint + path, {
      ...init, headers: { ...headers, ...init?.headers }, signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error('Google Drive вернул ошибку (' + response.status + ')');
    return response.json();
  }

  async function upload(kind: 'profiles' | 'folders', payload: unknown) {
    const name = kind === 'profiles' ? fileName : foldersFileName;
    const boundary = 'sshdesk-' + crypto.randomUUID();
    const body = '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify({ name, parents: ['appDataFolder'], mimeType: 'application/json' }) +
      '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(payload) + '\r\n--' + boundary + '--\r\n';
    const result = await drive('/upload/drive/v3/files?uploadType=multipart&fields=id', {
      method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body,
    }) as { id: string };
    return result.id;
  }

  async function list() {
    let pageToken: string | undefined;
    const profiles: string[] = [];
    const folders: string[] = [];
    do {
      const params = new URLSearchParams({
        spaces: 'appDataFolder', q: "(name = '" + fileName + "' or name = '" + foldersFileName + "') and trashed = false",
        fields: 'nextPageToken,files(id,name)', pageSize: '1000',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const result = await drive('/drive/v3/files?' + params) as { files: { id: string; name: string }[]; nextPageToken?: string };
      for (const file of result.files) (file.name === foldersFileName ? folders : profiles).push(file.id);
      pageToken = result.nextPageToken;
    } while (pageToken);
    return { profiles, folders };
  }
  return reconcileProfiles(api, {
    checkpoint: checkpointKey, list, write: upload,
    read: id => drive('/drive/v3/files/' + encodeURIComponent(id) + '?alt=media'),
  }, storage);
}

export async function reconcileProfiles(api: Api, remote: SyncStorage, storage: Storage = localStorage) {
  const raw = storage.getItem(remote.checkpoint);
  const checkpoint: Checkpoint = raw ? JSON.parse(raw) : { device: crypto.randomUUID(), profiles: [] };
  const previous = new Map(checkpoint.profiles.map(profile => [profile.id, profile]));
  const local = new Map((await api.profiles()).map(profile => [profile.id, profile]));
  const latest = new Map<string, Change>();
  const cacheKey = (id: string) => remote.checkpoint + '/' + id;
  let maxClock = 0;

  function merge(change: Change) {
    if (!change || typeof change.id !== 'string' || change.id.length < 1 || change.id.length > 80 ||
        typeof change.device !== 'string' || !Number.isSafeInteger(change.clock) || change.clock < 1 ||
        (change.profile !== null && (!change.profile || change.profile.id !== change.id || !validProfile(change.profile)))) {
      throw new Error('Некорректная запись синхронизации в облаке');
    }
    maxClock = Math.max(maxClock, change.clock);
    const current = latest.get(change.id);
    if (!current || current.clock < change.clock || (current.clock === change.clock && current.device < change.device)) {
      latest.set(change.id, change);
    }
  }

  const { profiles: cloudFiles, folders: cloudFolderFiles } = await remote.list();

  for (let index = 0; index < cloudFiles.length; index += 8) {
    const ids = cloudFiles.slice(index, index + 8);
    const batches = await Promise.all(ids.map(async id => {
      const cached = downloaded.get(cacheKey(id));
      if (cached) return cached;
      const changes = await remote.read(id) as Change[];
      if (!Array.isArray(changes)) throw new Error('Некорректный файл синхронизации');
      return changes;
    }));
    for (const [offset, changes] of batches.entries()) {
      changes.forEach(merge);
      downloaded.set(cacheKey(ids[offset]), changes);
    }
  }

  const changes: Change[] = [];
  for (const id of new Set([...local.keys(), ...previous.keys()])) {
    const before = previous.get(id);
    const current = local.get(id);
    const remote = latest.get(id);
    if (equal(before, current) || (remote && equal(remote.profile, current))) continue;
    changes.push({ id, clock: ++maxClock, device: checkpoint.device, profile: current ? portable(current) : null });
  }
  if (changes.length) {
    const id = await remote.write('profiles', changes);
    downloaded.set(cacheKey(id), changes);
    changes.forEach(merge);
  }

  // Keep the checkpoint in step with each successful local write.
  const applied = new Map([...local].map(([id, profile]) => [id, portable(profile)]));
  const saveCheckpoint = () => storage.setItem(remote.checkpoint, JSON.stringify({
    device: checkpoint.device, profiles: [...applied.values()],
  }));
  saveCheckpoint();
  for (const [id, change] of latest) {
    const current = local.get(id);
    if (equal(current, change.profile)) continue;
    if (change.profile) {
      const key = change.profile.auth === 'password' ? '' : current?.key ?? '';
      await api.save({ ...portable(change.profile), key }, '', Boolean(current?.hasSecret));
      applied.set(id, portable(change.profile));
    } else {
      await api.remove(id);
      applied.delete(id);
    }
    saveCheckpoint();
  }
  const remoteFolders = new Set<string>();
  for (const id of cloudFolderFiles) {
    const folders = downloadedFolders.get(cacheKey(id)) ?? await remote.read(id) as string[];
    if (!Array.isArray(folders) || folders.some(folder => typeof folder !== 'string' || !folder || normalizeGroup(folder) !== folder)) {
      throw new Error('Некорректный список папок в облаке');
    }
    downloadedFolders.set(cacheKey(id), folders);
    folders.forEach(folder => remoteFolders.add(folder));
  }
  const localFolders = new Set(await api.serverFolders());
  const newFolders = [...localFolders].filter(folder => !remoteFolders.has(folder));
  if (newFolders.length) {
    const id = await remote.write('folders', newFolders);
    downloadedFolders.set(cacheKey(id), newFolders);
  }
  for (const folder of remoteFolders) {
    if (!localFolders.has(folder)) await api.addServerFolder(folder);
  }
  return applied.size;
}
