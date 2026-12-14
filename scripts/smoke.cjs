const assert = require('node:assert/strict');
const { generateKeyPairSync, randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { mkdtemp, readFile, rm, rmdir, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { Server, utils } = require('ssh2');

async function main() {
  const folder = await mkdtemp(path.join(tmpdir(), 'ssh-desk-'));
  const uploadPath = path.join(folder, 'upload.txt');
  const downloadPath = path.join(folder, 'download.txt');
  const data = Buffer.from('file contents');
  const handlers = new Map();
  const events = new EventEmitter();
  const frame = {};
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    setWindowOpenHandler() {},
    send(_channel, event) { events.emit(event.kind, event); },
  });
  let markLoaded;
  const loaded = new Promise(resolve => { markLoaded = resolve; });
  class BrowserWindow extends EventEmitter {
    webContents = webContents;
    removeMenu() {}
    isDestroyed() { return false; }
    loadFile() { markLoaded(); }
  }
  const electron = {
    app: Object.assign(new EventEmitter(), {
      requestSingleInstanceLock: () => true, whenReady: async () => {}, getPath: () => folder, getVersion: () => '0.5.0',
    }),
    BrowserWindow,
    dialog: {
      showMessageBox: async () => ({ response: 1 }),
      showOpenDialog: async () => ({ filePaths: [uploadPath] }),
      showSaveDialog: async () => ({ filePath: downloadPath }),
    },
    ipcMain: { handle: (name, action) => handlers.set(name, action), on() {} },
  };
  const load = Module._load;
  try {
    Module._load = function (name, ...args) {
      return name === 'electron' ? electron : load.call(this, name, ...args);
    };
    require('../dist/main.js');
  } finally {
    Module._load = load;
  }
  await loaded;

  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    .export({ format: 'pem', type: 'pkcs1' });
  const remoteFiles = new Map([['/home/demo/example.txt', data]]);
  const server = new Server({ hostKeys: [privateKey] }, connection => {
    connection.on('authentication', context => {
      if (context.method === 'password' && context.username === 'demo' && context.password === 'test-only') {
        context.accept();
      } else {
        context.reject(['password']);
      }
    });
    connection.on('session', accept => {
      const session = accept();
      session.on('pty', acceptPty => acceptPty());
      session.on('shell', acceptShell => acceptShell().write('SSH Desk smoke test'));
      session.on('sftp', acceptSftp => {
        const sftp = acceptSftp();
        const { EOF, OK, NO_SUCH_FILE } = utils.sftp.STATUS_CODE;
        const attributes = file => ({ mode: 0o100644, size: file.length });
        sftp.on('REALPATH', id => sftp.name(id, [{ filename: '/home/demo', longname: '/home/demo', attrs: {} }]));
        sftp.on('OPENDIR', id => sftp.handle(id, Buffer.from('directory')));
        sftp.on('READDIR', id => {
          if (sftp.listed) return sftp.status(id, utils.sftp.STATUS_CODE.EOF);
          sftp.listed = true;
          sftp.name(id, [{ filename: 'example.txt', longname: 'example.txt', attrs: { mode: 0o100644, size: 12 } }]);
        });
        sftp.on('CLOSE', id => sftp.status(id, utils.sftp.STATUS_CODE.OK));
        sftp.on('LSTAT', (id, name) => {
          const file = remoteFiles.get(name);
          if (file) return sftp.attrs(id, attributes(file));
          sftp.status(id, NO_SUCH_FILE);
        });
        sftp.on('OPEN', (id, name, flags) => {
          if (flags & utils.sftp.OPEN_MODE.CREAT) remoteFiles.set(name, Buffer.alloc(0));
          if (remoteFiles.has(name)) return sftp.handle(id, Buffer.from(name));
          sftp.status(id, NO_SUCH_FILE);
        });
        sftp.on('FSTAT', (id, handle) => sftp.attrs(id, attributes(remoteFiles.get(handle.toString()))));
        sftp.on('READ', (id, handle, offset, length) => {
          const file = remoteFiles.get(handle.toString());
          if (offset >= file.length) return sftp.status(id, EOF);
          sftp.data(id, file.subarray(offset, offset + length));
        });
        sftp.on('WRITE', (id, handle, offset, chunk) => {
          const name = handle.toString();
          const previous = remoteFiles.get(name);
          const next = Buffer.alloc(Math.max(previous.length, offset + chunk.length));
          previous.copy(next);
          chunk.copy(next, offset);
          remoteFiles.set(name, next);
          sftp.status(id, OK);
        });
        sftp.on('RENAME', (id, from, to) => {
          remoteFiles.set(to, remoteFiles.get(from));
          remoteFiles.delete(from);
          sftp.status(id, OK);
        });
      });
    });
  });
  const id = randomUUID();
  const invoke = (name, ...args) => handlers.get(name)({ sender: webContents, senderFrame: frame }, ...args);
  try {
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const profile = await invoke('save', {
      id: '', name: 'Local test', host: '127.0.0.1', port: server.address().port,
      user: 'demo', folder: '.', key: '',
    }, '', false);
    assert.deepEqual(invoke('profiles'), [profile]);
    await invoke('add-server-folder', 'Работа/Продакшн');
    await invoke('move-profile', profile.id, 'Работа/Продакшн');
    assert.deepEqual(invoke('profiles'), [{ ...profile, group: 'Работа/Продакшн' }]);
    const saved = JSON.parse(await readFile(path.join(folder, 'profiles.json'), 'utf8'));
    assert.equal(saved.profiles[0].id, profile.id);
    assert.equal(saved.profiles[0].group, 'Работа/Продакшн');
    await invoke('move-profile', profile.id, '');
    assert.equal(invoke('profiles')[0].group, '');
    const output = once(events, 'data');
    await invoke('connect', profile.id, id, 'test-only');
    assert.equal(Buffer.from((await output)[0].data).toString(), 'SSH Desk smoke test');
    assert.deepEqual(await invoke('list', id, '.'), {
      folder: '/home/demo', files: [{ name: 'example.txt', directory: false, size: 12 }],
    });
    await writeFile(uploadPath, data);
    await invoke('upload', id, '/home/demo');
    assert.deepEqual(remoteFiles.get('/home/demo/upload.txt'), data);
    await invoke('download', id, '/home/demo/example.txt');
    assert.deepEqual(await readFile(downloadPath), data);
    console.log('SSH shell, SFTP listing and transfers, and profile persistence passed.');
  } finally {
    invoke('close', id);
    server.close();
    for (const filename of ['profiles.json', 'profiles.json.tmp', 'upload.txt', 'download.txt']) {
      await rm(path.join(folder, filename), { force: true });
    }
    await rmdir(folder);
  }
}

const timer = setTimeout(() => {
  console.error('Smoke test timed out');
  process.exit(1);
}, 15000);
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => clearTimeout(timer));
