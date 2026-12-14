import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { Client, type ClientChannel, type SFTPWrapper } from 'ssh2';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { normalizeGroup, type Profile, type SessionEvent } from './shared';
import { desktopDriveToken } from './google-auth';
import { webDavAccount, webDavConnect, webDavDisconnect, webDavRequest } from './webdav';

type Stored = Omit<Profile, 'hasSecret'> & { encrypted?: string };
type Session = { client: Client; shell?: ClientChannel; sftp?: Promise<SFTPWrapper> };
type Store = { profiles: Stored[]; keys: Record<string, string>; folders?: string[] };
let window: BrowserWindow;
let store: Store = { profiles: [], keys: {} };
let writes = Promise.resolve();
const sessions = new Map<string, Session>();
const file = () => join(app.getPath('userData'), 'profiles.json');

function update(change: (draft: Store) => void) {
  const task = writes.then(async () => {
    const draft = structuredClone(store);
    change(draft);
    const temp = file() + '.tmp';
    await writeFile(temp, JSON.stringify(draft, null, 2));
    await rename(temp, file());
    store = draft;
  });
  writes = task.catch(() => {});
  return task;
}

function send(event: SessionEvent) {
  if (!window.isDestroyed()) window.webContents.send('session-event', event);
}

function session(id: string) {
  const value = sessions.get(id);
  if (!value) throw new Error('Подключение закрыто');
  return value;
}

function sftp(id: string) {
  const value = session(id);
  return value.sftp ??= new Promise<SFTPWrapper>((resolve, reject) => {
    value.client.sftp((error, channel) => error ? reject(new Error('SFTP недоступен: ' + error.message)) : resolve(channel));
  }).catch(error => {
    value.sftp = undefined;
    throw error;
  });
}

function publicProfile({ encrypted, ...profile }: Stored): Profile {
  return { ...profile, auth: profile.auth ?? (profile.key ? 'key' : 'password'), hasSecret: Boolean(encrypted) };
}

function handle<T extends unknown[], R>(name: string, action: (...args: T) => R) {
  ipcMain.handle(name, (event, ...args) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('Недопустимый источник запроса');
    }
    return action(...(args as T));
  });
}

function string(value: unknown, limit = 4096): string {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) {
    throw new Error('Недопустимое текстовое поле');
  }
  return value;
}

function encryptionAvailable() {
  return safeStorage.isAsyncEncryptionAvailable();
}

handle('profiles', () => store.profiles.map(publicProfile));
handle('server-folders', () => store.folders ?? []);
handle('add-server-folder', (path: string) => {
  const folder = normalizeGroup(string(path));
  if (!folder) throw new Error('Введите имя папки');
  return update(draft => {
    draft.folders = [...new Set([...(draft.folders ?? []), folder])];
  });
});
handle('move-profile', (id: string, path: string) => {
  const group = normalizeGroup(string(path));
  return update(draft => {
    const profile = draft.profiles.find(item => item.id === id);
    if (!profile) throw new Error('Профиль не найден');
    profile.group = group;
  });
});
handle('app-version', () => app.getVersion());
handle('open-release', () => shell.openExternal('https://github.com/fazanis/ssh-Desk/releases/latest'));
handle('save', async (input: Profile, secret: string, remember: boolean) => {
  const profile: Stored = {
    id: string(input.id, 80) || randomUUID(), name: string(input.name, 120).trim(),
    host: string(input.host, 253).trim(), user: string(input.user, 128).trim(),
    port: input.port, key: string(input.key), folder: string(input.folder) || '.',
    group: normalizeGroup(string(input.group ?? '')),
    auth: input.auth ?? (input.key ? 'key' : 'password'),
  };
  string(secret, 16384);
  if (!profile.host || !profile.user || !Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) {
    throw new Error('Укажите сервер, имя пользователя и порт от 1 до 65535');
  }
  profile.name ||= profile.user + '@' + profile.host;
  if (remember === true && secret) {
    if (!await encryptionAvailable()) throw new Error('Шифрование Windows недоступно');
    profile.encrypted = (await safeStorage.encryptStringAsync(secret)).toString('base64');
  }
  await update(draft => {
    const index = draft.profiles.findIndex(item => item.id === profile.id);
    const old = draft.profiles[index];
    if (remember === true && !secret && old?.host === profile.host && old.port === profile.port &&
        old.user === profile.user && old.key === profile.key) profile.encrypted = old.encrypted;
    if (index < 0) draft.profiles.push(profile);
    else draft.profiles[index] = profile;
  });
  return publicProfile(profile);
});
handle('remove', (id: string) => update(draft => {
  draft.profiles = draft.profiles.filter(profile => profile.id !== id);
}));
handle('key', async () => (await dialog.showOpenDialog(window, { properties: ['openFile'] })).filePaths[0]);
handle('drive-token', (interactive: boolean) => desktopDriveToken(window, interactive === true));
handle('webdav-account', webDavAccount);
handle('webdav-connect', webDavConnect);
handle('webdav-disconnect', webDavDisconnect);
handle('webdav-request', webDavRequest);

handle('connect', async (profileId: string, id: string, secret: string) => {
  string(id, 80);
  string(secret, 16384);
  if (!id || sessions.has(id)) throw new Error('Вкладка уже подключена');
  const profile = store.profiles.find(item => item.id === profileId);
  if (!profile) throw new Error('Профиль не найден');
  if (profile.auth === 'key' && !profile.key) throw new Error('Выберите приватный ключ на этом устройстве');
  const client = new Client();
  const value: Session = { client };
  sessions.set(id, value);
  let failure = '';
  try {
    const privateKey = profile.key ? await readFile(profile.key) : undefined;
    if (!secret && profile.encrypted && await encryptionAvailable()) {
      try {
        secret = (await safeStorage.decryptStringAsync(Buffer.from(profile.encrypted, 'base64'))).result;
      } catch {
        throw new Error('Не удалось прочитать сохранённый пароль. Введите его повторно.');
      }
    }
    if (sessions.get(id) !== value) throw new Error('Подключение отменено');
    await new Promise<void>((resolve, reject) => {
      client.on('error', error => {
        failure ||= error.message;
        reject(new Error(failure));
      });
      client.once('close', () => {
        if (sessions.get(id) === value) sessions.delete(id);
        reject(new Error(failure || 'Соединение закрыто'));
        send({ kind: 'closed', id, message: failure || 'Соединение закрыто' });
      });
      client.once('ready', () => {
        client.shell({ term: 'xterm-256color', cols: 80, rows: 24 }, (error, shell) => {
          if (error) return reject(error);
          value.shell = shell;
          shell.on('data', (data: Buffer) => send({ kind: 'data', id, data }));
          shell.stderr.on('data', (data: Buffer) => send({ kind: 'data', id, data }));
          shell.once('close', () => client.end());
          resolve();
        });
      });
      client.connect({
        host: profile.host, port: profile.port, username: profile.user,
        privateKey, passphrase: privateKey ? secret || undefined : undefined,
        password: privateKey ? undefined : secret, readyTimeout: 90000,
        keepaliveInterval: 20000,
        hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
          const endpoint = JSON.stringify([profile.host.toLowerCase(), profile.port]);
          const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
          const known = store.keys[endpoint];
          if (known) {
            if (known !== fingerprint) failure = 'Ключ сервера изменился. Подключение остановлено.';
            verify(known === fingerprint);
            return;
          }
          void dialog.showMessageBox(window, {
            type: 'warning', title: 'Ключ SSH-сервера', message: profile.host + ':' + profile.port,
            detail: fingerprint + '\nСверьте отпечаток с отпечатком сервера перед подключением.',
            buttons: ['Отмена', 'Доверять и подключиться'], defaultId: 0, cancelId: 0,
          }).then(async ({ response }) => {
            if (response !== 1 || sessions.get(id) !== value) {
              failure = 'Ключ сервера не подтверждён.';
              return verify(false);
            }
            await update(draft => {
              if (draft.keys[endpoint] && draft.keys[endpoint] !== fingerprint) throw new Error('Ключ сервера изменился');
              draft.keys[endpoint] = fingerprint;
            });
            verify(sessions.get(id) === value);
          }).catch(() => {
            failure = 'Не удалось сохранить доверенный ключ сервера.';
            verify(false);
          });
        },
      });
    });
  } catch (error) {
    sessions.delete(id);
    client.destroy();
    throw error;
  }
});

handle('close', (id: string) => {
  const value = sessions.get(id);
  sessions.delete(id);
  value?.client.destroy();
});
ipcMain.on('input', (event, id: string, data: string) => {
  if (event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame &&
      typeof data === 'string' && data.length <= 1024 * 1024) sessions.get(id)?.shell?.write(data);
});
ipcMain.on('resize', (event, id: string, cols: number, rows: number) => {
  if (event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame &&
      [cols, rows].every(value => Number.isInteger(value) && value > 0 && value <= 1000)) {
    sessions.get(id)?.shell?.setWindow(rows, cols, 0, 0);
  }
});

handle('list', async (id: string, folder: string) => {
  string(folder);
  const channel = await sftp(id);
  return new Promise((resolve, reject) => {
    channel.realpath(folder, (error, path) => {
      if (error) return reject(error);
      channel.readdir(path, (listError, files) => {
        if (listError) return reject(listError);
        resolve({ folder: path, files: files.filter(file => file.filename !== '.' && file.filename !== '..')
          .map(file => ({ name: file.filename, directory: file.attrs.isDirectory(), size: file.attrs.size })) });
      });
    });
  });
});
handle('mkdir', async (id: string, path: string) => {
  string(path);
  const channel = await sftp(id);
  return new Promise<void>((resolve, reject) => channel.mkdir(path, error => error ? reject(error) : resolve()));
});
handle('rename', async (id: string, from: string, to: string) => {
  string(from);
  string(to);
  const channel = await sftp(id);
  return new Promise<void>((resolve, reject) => channel.rename(from, to, error => error ? reject(error) : resolve()));
});

handle('upload', async (id: string, folder: string) => {
  string(folder);
  const channel = await sftp(id);
  const result = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'] });
  for (const local of result.filePaths) {
    const name = basename(local);
    const target = posix.join(folder, name);
    const temp = posix.join(folder, '.sshdesk-' + randomUUID() + '.part');
    const exists = await new Promise<boolean>((resolve, reject) => {
      channel.lstat(target, error => {
        if (!error) return resolve(true);
        if ((error as Error & { code?: number }).code === 2) return resolve(false);
        reject(error);
      });
    });
    if (exists) throw new Error('Файл «' + name + '» уже существует. Переименуйте его перед загрузкой.');
    let bytes = 0;
    const source = createReadStream(local);
    source.on('data', chunk => send({ kind: 'progress', id, name, bytes: bytes += chunk.length }));
    try {
      await pipeline(source, channel.createWriteStream(temp, { flags: 'wx' }));
      await new Promise<void>((resolve, reject) => channel.rename(temp, target, error => error ? reject(error) : resolve()));
    } catch (error) {
      if (sessions.has(id)) channel.unlink(temp, () => {});
      throw error;
    }
  }
});
handle('download', async (id: string, remote: string) => {
  string(remote);
  const channel = await sftp(id);
  const name = posix.basename(remote);
  const { filePath } = await dialog.showSaveDialog(window, { defaultPath: name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') });
  if (!filePath) return;
  const temp = filePath + '.' + randomUUID() + '.part';
  let bytes = 0;
  const source = channel.createReadStream(remote);
  source.on('data', (chunk: Buffer) => send({ kind: 'progress', id, name, bytes: bytes += chunk.length }));
  try {
    await pipeline(source, createWriteStream(temp, { flags: 'wx' }));
    await rename(temp, filePath);
  } finally {
    await rm(temp, { force: true });
  }
});

async function start() {
  try {
    store = JSON.parse(await readFile(file(), 'utf8')) as Store;
    if (!Array.isArray(store.profiles) || !store.keys) throw new Error();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      dialog.showErrorBox('SSH Desk', 'Не удалось прочитать profiles.json. Восстановите файл профилей и запустите приложение повторно.');
      app.quit();
      return;
    }
  }
  window = new BrowserWindow({
    title: 'SSH Desk ' + app.getVersion(),
    width: 1400, height: 900, minWidth: 850, minHeight: 575, backgroundColor: '#111820',
    webPreferences: { preload: join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('closed', () => {
    for (const { client } of sessions.values()) client.destroy();
    sessions.clear();
  });
  window.removeMenu();
  await window.loadFile(join(__dirname, 'index.html'));
}
if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  void app.whenReady().then(start);
} else {
  app.quit();
}
app.on('window-all-closed', () => app.quit());
