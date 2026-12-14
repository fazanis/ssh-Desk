import { app, safeStorage } from 'electron';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WebDavAccount, WebDavRequest } from './shared';

type Credentials = WebDavAccount & { password: string };
const maxBytes = 4 * 1024 * 1024;
const allowedFile = /^(profiles|folders)-[a-f0-9-]{36}\.json$/;
let saved: Credentials | null | undefined;
const location = () => join(app.getPath('userData'), 'webdav.bin');

async function load(): Promise<Credentials | null> {
  if (saved !== undefined) return saved;
  try {
    const bytes = await readFile(location());
    const clear = await safeStorage.decryptStringAsync(bytes);
    return saved = JSON.parse(clear.result) as Credentials;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return saved = null;
    throw new Error('Не удалось открыть сохранённый доступ WebDAV. Подключитесь повторно.');
  }
}

export async function webDavAccount(): Promise<WebDavAccount | null> {
  const credentials = await load();
  return credentials ? { url: credentials.url, username: credentials.username } : null;
}

export async function webDavConnect(account: WebDavAccount, password: string) {
  const url = new URL(account.url.trim());
  const username = account.username.trim();
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Укажите HTTPS-адрес WebDAV без логина и пароля в ссылке');
  }
  if (!username || username.includes(':') || !password || username.length > 255 || password.length > 4096) {
    throw new Error('Проверьте логин и пароль WebDAV');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  const credentials: Credentials = { url: url.href, username, password };
  await list(credentials);
  if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Защищённое хранилище Windows недоступно');
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(credentials));
  const temporary = location() + '.tmp';
  await writeFile(temporary, encrypted);
  await rename(temporary, location());
  saved = credentials;
  return { url: credentials.url, username };
}

export async function webDavDisconnect() {
  await rm(location(), { force: true });
  saved = null;
}

async function request(credentials: Credentials, method: string, file?: string, content?: string) {
  if (file !== undefined && !allowedFile.test(file)) throw new Error('Недопустимый файл синхронизации');
  const target = new URL('ssh-desk-sync-v1/' + (file ?? ''), credentials.url);
  const headers: Record<string, string> = {
    Authorization: 'Basic ' + Buffer.from(credentials.username + ':' + credentials.password).toString('base64'),
  };
  if (method === 'PROPFIND') headers.Depth = '1';
  if (method === 'PUT') {
    if (content === undefined || Buffer.byteLength(content) > maxBytes) throw new Error('Слишком большой файл синхронизации');
    headers['Content-Type'] = 'application/json';
    headers['If-None-Match'] = '*';
  }
  return fetch(target, { method, headers, body: content, redirect: 'error', signal: AbortSignal.timeout(20000) });
}

async function text(response: Response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const buffer: Uint8Array[] = [];
  let size = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new Error('Слишком большой ответ WebDAV');
      buffer.push(chunk.value);
    }
    return Buffer.concat(buffer).toString('utf8');
  } finally {
    await reader.cancel();
  }
}

async function list(credentials: Credentials) {
  let response = await request(credentials, 'PROPFIND');
  if (response.status === 404) {
    await response.body?.cancel();
    const created = await request(credentials, 'MKCOL');
    await created.body?.cancel();
    if (!created.ok && created.status !== 405) throw new Error('Не удалось создать папку WebDAV (' + created.status + ')');
    response = await request(credentials, 'PROPFIND');
  }
  if (response.status !== 207) {
    await response.body?.cancel();
    throw new Error('Не удалось открыть папку WebDAV (' + response.status + ')');
  }
  return text(response);
}

export async function webDavRequest(operation: WebDavRequest) {
  const credentials = await load();
  if (!credentials) throw new Error('Сначала подключите WebDAV');
  if (operation.kind === 'list') return list(credentials);
  if (operation.kind !== 'read' && operation.kind !== 'write') throw new Error('Неизвестная операция WebDAV');
  if (typeof operation.file !== 'string' || !allowedFile.test(operation.file)) throw new Error('Недопустимый файл синхронизации');
  const response = await request(credentials, operation.kind === 'read' ? 'GET' : 'PUT', operation.file,
    operation.kind === 'write' ? operation.content : undefined);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Ошибка WebDAV (' + response.status + ')');
  }
  if (operation.kind === 'read') return text(response);
  await response.body?.cancel();
  return '';
}
