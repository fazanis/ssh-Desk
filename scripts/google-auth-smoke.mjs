import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

const directory = await mkdtemp(join(tmpdir(), 'ssh-desk-oauth-'));
const originalFetch = globalThis.fetch;
const credentials = { client_id: 'fixture.apps.googleusercontent.com', client_secret: 'fixture' };
let opened;
let tokenRequests = 0;
const electron = {
  app: { getPath: () => directory },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async value => ({ result: value.toString() }),
  },
  shell: {
    openExternal: async url => {
      opened = new URL(url);
      assert.equal(opened.origin, 'https://accounts.google.com');
      assert.equal(opened.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.appdata');
      const callback = new URL(opened.searchParams.get('redirect_uri'));
      assert.equal(callback.hostname, '127.0.0.1');
      callback.searchParams.set('code', 'fixture-code');
      callback.searchParams.set('state', 'wrong-state');
      assert.equal((await originalFetch(callback)).status, 404);
      callback.searchParams.set('state', opened.searchParams.get('state'));
      const accepted = await originalFetch(callback);
      assert.equal(accepted.status, 200);
      await accepted.text();
    },
  },
};

async function loadOAuth(client) {
  const bundle = await build({ entryPoints: ['src/google-auth.ts'], bundle: true, write: false,
    platform: 'node', format: 'cjs', external: ['electron'],
    define: { __GOOGLE_DESKTOP_CLIENT__: JSON.stringify(client) },
  });
  const require = createRequire(import.meta.url);
  const module = { exports: {} };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
    module, module.exports, id => id === 'electron' ? electron : require(id),
  );
  return module.exports.desktopDriveToken;
}

try {
  const withoutClient = await loadOAuth(null);
  assert.equal(await withoutClient(false), null);
  await assert.rejects(withoutClient(true), /не настроен вход/);
  assert.equal(opened, undefined);
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    tokenRequests++;
    const body = options.body;
    assert.equal(body.get('client_id'), credentials.client_id);
    if (body.get('grant_type') === 'refresh_token') {
      assert.equal(body.get('refresh_token'), 'fixture-refresh');
      return Response.json({ access_token: 'refreshed' });
    }
    assert.equal(body.get('code'), 'fixture-code');
    assert.equal(opened.searchParams.get('code_challenge'), createHash('sha256').update(body.get('code_verifier')).digest('base64url'));
    return Response.json({ access_token: 'initial', refresh_token: 'fixture-refresh' });
  };
  const start = await loadOAuth(credentials);
  assert.equal(await start(false), null);
  assert.equal(await start(true), 'initial');
  assert.equal(await start(false), 'refreshed');
  assert.equal(tokenRequests, 2);
  console.log('Google authorization URL, loopback state, PKCE and token refresh passed.');
} finally {
  globalThis.fetch = originalFetch;
  for (const filename of ['google-drive.bin', 'google-drive.bin.tmp']) {
    await rm(join(directory, filename), { force: true });
  }
  await rmdir(directory);
}
