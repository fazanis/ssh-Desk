import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, dialog, safeStorage, shell, type BrowserWindow } from 'electron';

type Credentials = { client_id: string; client_secret: string };
let credentials: Credentials | undefined;
type Grant = Credentials & { refresh_token: string };
const grantPath = () => join(app.getPath('userData'), 'google-drive.bin');

async function exchange(parameters: Record<string, string>) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', signal: AbortSignal.timeout(30000), body: new URLSearchParams(parameters),
  });
  const result = await response.json() as { access_token?: string; refresh_token?: string; error?: string };
  if (result.error === 'invalid_grant' && parameters.grant_type === 'refresh_token') return null;
  if (!response.ok || !result.access_token) throw new Error('Google не выдал токен доступа (' + response.status + ')');
  return result;
}

async function restoreGrant() {
  try {
    const encrypted = await readFile(grantPath());
    if (!await safeStorage.isAsyncEncryptionAvailable()) return null;
    return JSON.parse((await safeStorage.decryptStringAsync(encrypted)).result) as Grant;
  } catch {
    return null;
  }
}

export async function desktopDriveToken(window: BrowserWindow, interactive: boolean): Promise<string | null> {
  const grant = await restoreGrant();
  if (grant) {
    const result = await exchange({ ...grant, grant_type: 'refresh_token' });
    if (result?.access_token) return result.access_token;
    await rm(grantPath(), { force: true });
    credentials = grant;
  }
  if (!interactive) return null;
  if (!credentials) {
    const config = await dialog.showOpenDialog(window, {
      title: 'Выберите JSON OAuth-клиента Google Cloud (Desktop app)',
      properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (config.canceled) return null;
    const { installed } = JSON.parse(await readFile(config.filePaths[0], 'utf8')) as { installed?: Credentials };
    if (!installed?.client_id?.endsWith('.apps.googleusercontent.com') || typeof installed.client_secret !== 'string') {
      throw new Error('Требуется JSON OAuth-клиента типа Desktop app');
    }
    credentials = installed;
  }
  const { client_id, client_secret } = credentials;
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const server = createServer();
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Не удалось открыть локальный OAuth-порт');
    const redirect_uri = 'http://127.0.0.1:' + address.port + '/oauth';
    const authorize = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authorize.search = new URLSearchParams({
      client_id, redirect_uri, state, response_type: 'code',
      scope: 'https://www.googleapis.com/auth/drive.appdata',
      access_type: 'offline', prompt: 'consent',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const code = await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Вход в Google не завершён')), 180000);
      server.on('request', (request, response) => {
        const url = new URL(request.url || '/', redirect_uri);
        if (request.method !== 'GET' || url.pathname !== '/oauth' || url.searchParams.get('state') !== state) {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
          .end('Вернитесь в SSH Desk.');
        const value = url.searchParams.get('code');
        if (value) resolve(value);
        else reject(new Error('Вход в Google отменён'));
      });
      void shell.openExternal(authorize.toString()).catch(reject);
    }).finally(() => clearTimeout(timer));
    const result = await exchange({ client_id, client_secret, redirect_uri, code,
      code_verifier: verifier, grant_type: 'authorization_code' });
    if (result?.refresh_token && await safeStorage.isAsyncEncryptionAvailable()) {
      const encrypted = await safeStorage.encryptStringAsync(JSON.stringify({
        client_id, client_secret, refresh_token: result.refresh_token,
      }));
      const temporary = grantPath() + '.tmp';
      await writeFile(temporary, encrypted);
      await rename(temporary, grantPath());
    }
    return result?.access_token ?? null;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
