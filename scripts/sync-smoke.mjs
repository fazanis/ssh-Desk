import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({ entryPoints: ['src/drive-sync.ts'], platform: 'node',
  format: 'esm', bundle: true, write: false });
const { syncProfiles } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

function device() {
  const profiles = new Map();
  const folders = new Set();
  const storage = new Map();
  return {
    api: {
      profiles: async () => [...profiles.values()],
      serverFolders: async () => [...folders],
      addServerFolder: async path => folders.add(path),
      save: async profile => profiles.set(profile.id, profile),
      remove: async id => profiles.delete(id),
    },
    storage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  };
}

const cloud = [];
globalThis.fetch = async (target, options) => {
  const url = new URL(target);
  assert.equal(url.origin, 'https://www.googleapis.com');
  assert.equal(options.headers.Authorization, 'Bearer test-token');
  if (options.method === 'POST') {
    const body = options.body.split('\r\n\r\n');
    const name = JSON.parse(body[1].split('\r\n')[0]).name;
    cloud.push({ name, data: JSON.parse(body.at(-1).split('\r\n')[0]) });
    return Response.json({ id: cloud.length - 1 });
  }
  if (url.pathname === '/drive/v3/files') {
    return Response.json({ files: cloud.map(({ name }, id) => ({ id: String(id), name })) });
  }
  return Response.json(cloud[Number(url.pathname.split('/').at(-1))].data);
};

const desktop = device();
const android = device();
const run = ({ api, storage }) => syncProfiles(api, 'test-token', storage);
await desktop.api.save({
  id: 'one', name: 'Test', host: 'example.com', port: 22, user: 'demo', folder: '.',
  key: 'C:/private/key', hasSecret: true, group: 'Работа/Продакшн', auth: 'key',
});
assert.equal(await run(desktop), 1);
assert.equal(await run(android), 1);
const [profile] = await android.api.profiles();
assert.equal(profile.key, '');
assert.equal(profile.hasSecret, undefined);
assert.equal(profile.group, 'Работа/Продакшн');
assert.equal(profile.auth, 'key');
assert.equal(cloud[0].data[0].profile.key, undefined);
assert.equal(cloud[0].data[0].profile.hasSecret, undefined);
assert.equal(cloud.length, 1);
await android.api.save({ ...profile, name: 'Renamed', group: 'Работа/Тест' });
await run(android);
await run(desktop);
assert.equal((await desktop.api.profiles())[0].name, 'Renamed');
assert.equal((await desktop.api.profiles())[0].group, 'Работа/Тест');
await android.api.remove(profile.id);
assert.equal(await run(android), 0);
assert.equal(await run(desktop), 0);
assert.equal(await run(android), 0);
assert.equal(cloud.length, 3);
await desktop.api.addServerFolder('Работа/Пустая');
await run(desktop);
await run(android);
assert.deepEqual(await android.api.serverFolders(), ['Работа/Пустая']);
assert.equal(cloud.length, 4);
console.log('Cloud sync: profiles, empty folders, updates, deletions and local-only credentials passed.');

const updater = await build({ entryPoints: ['src/updates.ts'], platform: 'node',
  format: 'esm', bundle: true, write: false });
const { checkRelease } = await import('data:text/javascript;base64,' + Buffer.from(updater.outputFiles[0].text).toString('base64'));
globalThis.fetch = async target => {
  assert.equal(target, 'https://api.github.com/repos/fazanis/ssh-Desk/releases/latest');
  return Response.json({ tag_name: 'v0.10.0', draft: false, prerelease: false });
};
assert.equal(await checkRelease('0.4.0'), '0.10.0');
assert.equal(await checkRelease('0.10.0'), null);
assert.equal(await checkRelease('0.10.0-preview.1'), '0.10.0');
assert.equal(await checkRelease('1.0.0'), null);
console.log('GitHub release version comparison passed.');
