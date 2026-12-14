import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './android';
import { syncProfiles } from './drive-sync';
import { syncWebDav } from './webdav-sync';
import { checkRelease } from './updates';
import { ProfileDrag } from './profile-drag';
import { normalizeGroup, type Api, type Profile, type RemoteFile, type WebDavAccount } from './shared';

const api = (window as unknown as { sshDesk: Api }).sshDesk;
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const form = get<HTMLFormElement>('profileForm');
const profileDialog = get<HTMLDialogElement>('profileDialog');
const promptDialog = get<HTMLDialogElement>('promptDialog');
const syncDialog = get<HTMLDialogElement>('syncDialog');
const syncForm = get<HTMLFormElement>('syncForm');
const syncField = (name: string) => syncForm.elements.namedItem(name) as HTMLInputElement;
const promptValue = get<HTMLInputElement>('promptValue');
const folderInput = get<HTMLInputElement>('folder');
const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
const status = (message: string) => { get('status').textContent = message; };
const errorText = (error: unknown) => String(error instanceof Error ? error.message : error)
  .replace(/^Error invoking remote method '[^']+': Error: /, '');

interface Tab {
  id: string;
  profile: Profile;
  terminal: Terminal;
  fit: FitAddon;
  host: HTMLElement;
  ready: boolean;
  folder: string;
  files: RemoteFile[];
  message: string;
  generation: number;
  transferring: boolean;
}

let profiles: Profile[] = [];
let serverFolders: string[] = [];
let editing: Profile | undefined;
let active: Tab | undefined;
const tabs = new Map<string, Tab>();
let driveToken: string | null = null;
let davAccount: WebDavAccount | null = null;
let connectingDav = false;
const syncPreference = 'ssh-desk.sync-provider';
let provider = localStorage.getItem(syncPreference) === 'webdav' ? 'webdav' : 'google';
let syncing = false;
let queuedSync = false;
let movingProfile = false;
const closedGroups = new Set<string>();
const profileDrag = new ProfileDrag(get('profiles').parentElement!, get('rootDrop'), (profile, group) => {
  void moveProfile(profile, group);
});
const observer = new ResizeObserver(() => active?.fit.fit());
observer.observe(get('terminals').parentElement!);
const terminalKeys: Record<string, string> = { esc: '\x1b', tab: '\t', interrupt: '\x03', up: '\x1b[A', down: '\x1b[B' };
for (const key of get('terminalKeys').querySelectorAll<HTMLButtonElement>('button[data-key]')) {
  key.addEventListener('pointerdown', event => event.preventDefault());
  key.onclick = () => {
    if (active?.ready) api.input(active.id, terminalKeys[key.dataset.key!]);
  };
}

function button(name: string, action: () => void, label = name) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = name;
  element.setAttribute('aria-label', label);
  element.title = label;
  element.onclick = action;
  return element;
}

function ask(title: string, type: 'text' | 'password' | 'confirm', initial = '', remember?: (enabled: boolean) => void) {
  return new Promise<string | undefined>(resolve => {
    if (promptDialog.open) return resolve(undefined);
    get('promptTitle').textContent = title;
    get('promptLabel').hidden = type === 'confirm';
    promptValue.type = type === 'password' ? 'password' : 'text';
    promptValue.value = initial;
    const rememberLogin = get<HTMLInputElement>('rememberLogin');
    get('rememberLoginLabel').hidden = !remember;
    rememberLogin.checked = false;
    promptDialog.returnValue = 'cancel';
    promptDialog.addEventListener('close', () => {
      const value = promptDialog.returnValue === 'accept' ? promptValue.value : undefined;
      remember?.(value !== undefined && rememberLogin.checked);
      promptValue.value = '';
      resolve(value);
    }, { once: true });
    promptDialog.showModal();
    if (type !== 'confirm') {
      promptValue.focus();
      promptValue.select();
    }
  });
}

async function refreshProfiles() {
  const [updated, folders] = await Promise.all([api.profiles(), api.serverFolders()]);
  if (JSON.stringify(updated) === JSON.stringify(profiles) && JSON.stringify(folders) === JSON.stringify(serverFolders)) return;
  profiles = updated;
  serverFolders = folders;
  const tree = { profiles: [] as Profile[], folders: new Map<string, Group>() };
  const suggestions = new Set<string>();
  function ensureGroup(group: string) {
    let node = tree;
    let path = '';
    for (const part of group.split('/').filter(Boolean)) {
      path = path ? path + '/' + part : part;
      suggestions.add(path);
      let child = node.folders.get(part);
      if (!child) {
        child = { path, profiles: [], folders: new Map() };
        node.folders.set(part, child);
      }
      node = child;
    }
    return node;
  }
  for (const folder of serverFolders) ensureGroup(folder);
  for (const profile of profiles) {
    ensureGroup(profile.group ?? '').profiles.push(profile);
  }
  get('groups').replaceChildren(...[...suggestions].sort().map(path => {
    const option = document.createElement('option');
    option.value = path;
    return option;
  }));
  get('profiles').replaceChildren(...renderGroup(tree));
}

interface Group {
  path?: string;
  folders: Map<string, Group>;
  profiles: Profile[];
}

function renderGroup(group: Group): HTMLElement[] {
  const folders = [...group.folders.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, child]) => {
    const path = child.path!;
    const branch = document.createElement('details');
    branch.className = 'server-group';
    branch.dataset.profileGroup = path;
    branch.open = !closedGroups.has(path);
    branch.ontoggle = () => {
      if (branch.open) closedGroups.delete(path);
      else closedGroups.add(path);
    };
    const title = document.createElement('summary');
    title.textContent = name;
    title.title = path;
    const children = document.createElement('div');
    children.className = 'server-group-items';
    const add = button('＋', () => { void addServerFolder(path); }, 'Добавить подпапку в ' + path);
    add.className = 'nested-folder-add';
    children.append(add);
    children.append(...renderGroup(child));
    branch.append(title, children);
    return branch;
  });
  const servers = group.profiles.sort((a, b) => a.name.localeCompare(b.name)).map(profile => {
    const row = document.createElement('div');
    row.className = 'profile';
    const open = button(profile.name, () => { void openTab(profile); }, 'Подключиться: ' + profile.name);
    const address = document.createElement('small');
    address.textContent = profile.user + '@' + profile.host;
    open.append(address);
    const handle = button('⠿', () => {
      void ask('Переместить в папку (пусто — в корень)', 'text', profile.group ?? '').then(path => {
        if (path !== undefined) return moveProfile(profile, path);
      });
    }, 'Переместить: ' + profile.name);
    handle.className = 'profile-handle';
    profileDrag.bind(handle, profile);
    row.append(handle, open, button('⋯', () => edit(profile), 'Редактировать: ' + profile.name));
    return row;
  });
  return [...folders, ...servers];
}

async function moveProfile(profile: Profile, target: string) {
  if (movingProfile || syncing) return;
  movingProfile = true;
  try {
    const group = normalizeGroup(target);
    if (group === (profile.group ?? '')) return;
    await api.moveProfile(profile.id, group);
    let prefix = '';
    for (const part of group.split('/').filter(Boolean)) {
      prefix = prefix ? prefix + '/' + part : part;
      closedGroups.delete(prefix);
    }
    await refreshProfiles();
    status('«' + profile.name + '» → ' + (group || 'Корень списка'));
  } catch (error) {
    status(errorText(error));
  } finally {
    movingProfile = false;
  }
  void synchronize(false);
}

async function addServerFolder(parent = '') {
  const name = await ask(parent ? 'Новая папка в «' + parent + '»' : 'Новая папка профилей', 'text');
  if (name === undefined) return;
  try {
    const relative = normalizeGroup(name);
    if (!relative) throw new Error('Введите имя папки');
    const path = normalizeGroup(parent ? parent + '/' + relative : relative);
    let prefix = '';
    for (const part of path.split('/')) {
      prefix = prefix ? prefix + '/' + part : part;
      closedGroups.delete(prefix);
    }
    await api.addServerFolder(path);
    await refreshProfiles();
    void synchronize(false);
  } catch (error) {
    status(errorText(error));
  }
}

function edit(profile?: Profile) {
  editing = profile;
  form.reset();
  get('profileTitle').textContent = profile ? 'Редактировать профиль' : 'Новый профиль';
  get('profileError').textContent = '';
  get('deleteProfile').hidden = !profile;
  for (const name of ['name', 'host', 'user', 'port', 'key', 'folder', 'group'] as const) {
    if (profile) field(name).value = String(profile[name] ?? '');
  }
  field('remember').checked = Boolean(profile?.hasSecret);
  field('auth').value = profile?.auth ?? (profile?.key ? 'key' : 'password');
  profileDialog.showModal();
}

async function openTab(profile: Profile, forcePassword = false) {
  if (profile.auth === 'key' && !profile.key) {
    try {
      const key = await api.key();
      if (!key) return;
      profile = await api.save({ ...profile, key }, '', false);
      await refreshProfiles();
    } catch (error) {
      status(errorText(error));
      return;
    }
  }
  let secret = '';
  let remember = false;
  if (!profile.hasSecret || forcePassword) {
    const value = await ask(profile.key ? 'Фраза-пароль ключа (если задана)' : 'Пароль для ' + profile.name,
      'password', '', enabled => { remember = enabled; });
    if (value === undefined) return;
    secret = value;
  }
  const host = document.createElement('div');
  host.className = 'terminal-host';
  get('terminals').append(host);
  const terminal = new Terminal({
    fontFamily: 'Consolas, monospace', fontSize: 14, cursorBlink: true,
    theme: { background: '#10161d', foreground: '#e3ebf2', cursor: '#73e5bb' },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(host);
  const tab: Tab = {
    id: crypto.randomUUID(), profile, terminal, fit, host, ready: false,
    folder: profile.folder, files: [], message: 'Подключение…', generation: 0, transferring: false,
  };
  tabs.set(tab.id, tab);
  terminal.onData(data => { if (tab.ready) api.input(tab.id, data); });
  terminal.onResize(({ cols, rows }) => { if (tab.ready) api.resize(tab.id, cols, rows); });
  select(tab);
  try {
    await api.connect(profile.id, tab.id, secret);
    if (!tabs.has(tab.id)) return;
    tab.ready = true;
    api.resize(tab.id, terminal.cols, terminal.rows);
    status('Подключено к ' + profile.name);
    if (remember && secret) {
      try {
        const latest = (await api.profiles()).find(item => item.id === profile.id);
        if (latest?.host === profile.host && latest.user === profile.user && latest.port === profile.port && latest.key === profile.key) {
          await api.save(latest, secret, true);
          await refreshProfiles();
        }
      } catch (error) {
        status('Подключено. Пароль не сохранён: ' + errorText(error));
      }
    }
    await browse(tab, profile.folder);
  } catch (error) {
    if (!tabs.has(tab.id)) return;
    tab.ready = false;
    tab.message = errorText(error);
    if (active === tab) renderFiles();
    status(tab.message);
    if (profile.hasSecret && !forcePassword &&
        /аутентификац|authentication|passphrase|сохранённый пароль/i.test(tab.message)) {
      close(tab);
      await openTab(profile, true);
    }
  }
}

function select(tab?: Tab) {
  active = tab;
  get('empty').hidden = Boolean(tab);
  for (const item of tabs.values()) item.host.hidden = item !== tab;
  get('tabs').replaceChildren(...[...tabs.values()].map(item => {
    const row = document.createElement('div');
    row.className = item === tab ? 'tab active' : 'tab';
    row.append(button(item.profile.name, () => select(item)), button('×', () => close(item), 'Закрыть ' + item.profile.name));
    return row;
  }));
  renderFiles();
  if (tab) {
    tab.fit.fit();
    tab.terminal.focus();
  }
}

function close(tab: Tab) {
  tabs.delete(tab.id);
  tab.terminal.dispose();
  tab.host.remove();
  if (active === tab) select([...tabs.values()].at(-1));
  else select(active);
  void api.close(tab.id).catch(error => status(errorText(error)));
}

const remote = (folder: string, name: string) => folder.replace(/\/$/, '') + '/' + name;

async function browse(tab: Tab, folder: string) {
  const generation = ++tab.generation;
  tab.message = 'Чтение папки…';
  if (tab === active) renderFiles();
  try {
    const result = await api.list(tab.id, folder);
    if (generation !== tab.generation) return;
    tab.folder = result.folder;
    tab.files = result.files.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
    tab.message = tab.files.length ? '' : 'Папка пуста';
  } catch (error) {
    if (generation !== tab.generation) return;
    tab.message = errorText(error);
  }
  if (tab === active) renderFiles();
}

async function transfer(tab: Tab, operation: () => Promise<void>, refresh = false) {
  if (tab.transferring) return;
  tab.transferring = true;
  tab.message = 'Файловая операция…';
  if (active === tab) renderFiles();
  try {
    await operation();
    if (refresh && tab.ready) await browse(tab, tab.folder);
    else if (tab.ready) tab.message = '';
  } catch (error) {
    if (tab.ready) tab.message = errorText(error);
  } finally {
    tab.transferring = false;
    if (active === tab) renderFiles();
  }
}

function validName(name: string) {
  return name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0');
}

function renderFiles() {
  const tab = active;
  const enabled = Boolean(tab?.ready && !tab.transferring);
  for (const element of get<HTMLFormElement>('navigation').querySelectorAll('button, input')) {
    (element as HTMLButtonElement | HTMLInputElement).disabled = !enabled;
  }
  get<HTMLButtonElement>('upload').disabled = !enabled;
  get<HTMLButtonElement>('mkdir').disabled = !enabled;
  folderInput.value = tab?.folder ?? '';
  get('fileStatus').textContent = tab?.message ?? 'Откройте SSH-сессию для доступа к файлам.';
  get('files').replaceChildren(...(tab?.ready ? tab.files.map(file => {
    const row = document.createElement('li');
    row.className = 'file';
    const path = remote(tab.folder, file.name);
    const open = button((file.directory ? '▸ ' : '↓ ') + file.name, () => {
      if (file.directory) void browse(tab, path);
      else void transfer(tab, () => api.download(tab.id, path));
    });
    const rename = button('✎', () => {
      void ask('Новое имя', 'text', file.name).then(name => {
        if (name === undefined || name === file.name) return;
        if (!validName(name)) return status('Недопустимое имя файла');
        const destination = remote(path.slice(0, path.lastIndexOf('/') + 1), name);
        return transfer(tab, () => api.rename(tab.id, path, destination), true);
      });
    }, 'Переименовать ' + file.name);
    open.disabled = rename.disabled = !enabled;
    row.append(open, rename);
    return row;
  }) : []));
}

api.events(event => {
  const tab = tabs.get(event.id);
  if (!tab) return;
  if (event.kind === 'data') tab.terminal.write(event.data);
  if (event.kind === 'closed') {
    tab.ready = false;
    tab.generation++;
    tab.message = event.message;
    if (tab === active) renderFiles();
  }
  if (event.kind === 'progress') {
    tab.message = event.name + ' · ' + (event.bytes / 1024).toFixed(0) + ' КБ';
    if (tab === active) get('fileStatus').textContent = tab.message;
  }
});

get('new').onclick = () => edit();
get('newServerFolder').onclick = () => { void addServerFolder(); };
get('cancelProfile').onclick = () => profileDialog.close();
get('chooseKey').onclick = () => {
  void api.key().then(path => {
    if (!path) return;
    field('key').value = path;
    field('auth').value = 'key';
  }).catch(error => status(errorText(error)));
};
get('deleteProfile').onclick = () => {
  const profile = editing;
  if (!profile) return;
  void ask('Удалить профиль «' + profile.name + '»?', 'confirm').then(async result => {
    if (result === undefined) return;
    await api.remove(profile.id);
    profileDialog.close();
    await refreshProfiles();
    void synchronize(false);
  }).catch(error => { get('profileError').textContent = errorText(error); });
};
form.onsubmit = event => {
  event.preventDefault();
  let group: string;
  try {
    group = normalizeGroup(field('group').value);
  } catch (error) {
    get('profileError').textContent = errorText(error);
    return;
  }
  const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
  const auth = field('auth').value === 'key' ? 'key' : 'password';
  submit.disabled = true;
  void api.save({
    id: editing?.id ?? '', name: field('name').value, host: field('host').value,
    port: field('port').valueAsNumber, user: field('user').value,
    key: auth === 'key' ? field('key').value : '', folder: field('folder').value, group, auth,
  }, field('secret').value, field('remember').checked).then(async () => {
    profileDialog.close();
    await refreshProfiles();
    void synchronize(false);
  }).catch(error => { get('profileError').textContent = errorText(error); })
    .finally(() => { submit.disabled = false; });
};
profileDialog.addEventListener('close', () => { field('secret').value = ''; });
function chooseSyncProvider(value: 'webdav' | 'google') {
  provider = value;
  localStorage.setItem(syncPreference, value);
}

get('sync').onclick = () => {
  syncForm.reset();
  syncField('url').value = davAccount?.url ?? '';
  syncField('username').value = davAccount?.username ?? '';
  get('syncNow').hidden = !davAccount;
  get('syncDisconnect').hidden = !davAccount;
  get('syncError').textContent = '';
  get('syncState').textContent = provider === 'webdav' && davAccount ? 'Подключён WebDAV' :
    'Для WebDAV используйте пароль приложения от вашего облака.';
  syncDialog.showModal();
};
get('syncClose').onclick = () => syncDialog.close();
syncDialog.addEventListener('close', () => { syncField('password').value = ''; });
syncDialog.addEventListener('cancel', event => { if (connectingDav) event.preventDefault(); });
get('syncGoogle').onclick = () => {
  syncDialog.close();
  void synchronize(true, 'google');
};
get('syncNow').onclick = () => {
  chooseSyncProvider('webdav');
  syncDialog.close();
  void synchronize(true);
};
get('syncDisconnect').onclick = () => {
  void api.webDavDisconnect().then(() => {
    davAccount = null;
    get('syncNow').hidden = true;
    get('syncDisconnect').hidden = true;
    get('syncState').textContent = 'WebDAV отключён на этом устройстве.';
  }).catch(error => { get('syncError').textContent = errorText(error); });
};
syncForm.onsubmit = event => {
  event.preventDefault();
  if (connectingDav) return;
  connectingDav = true;
  const controls = syncForm.querySelectorAll<HTMLButtonElement>('button');
  controls.forEach(button => { button.disabled = true; });
  get('syncError').textContent = '';
  void api.webDavConnect({ url: syncField('url').value, username: syncField('username').value },
    syncField('password').value).then(account => {
    davAccount = account;
    chooseSyncProvider('webdav');
    syncDialog.close();
    return synchronize(true);
  }).catch(error => { get('syncError').textContent = errorText(error); })
    .finally(() => {
      connectingDav = false;
      controls.forEach(button => { button.disabled = false; });
    });
};
async function synchronize(interactive: boolean, selectedProvider = provider) {
  if (syncing || profileDialog.open || syncDialog.open || profileDrag.active || movingProfile) {
    queuedSync = true;
    return;
  }
  syncing = true;
  get<HTMLButtonElement>('sync').disabled = true;
  get<HTMLButtonElement>('new').disabled = true;
  get<HTMLButtonElement>('newServerFolder').disabled = true;
  get('profiles').inert = true;
  try {
    let count: number;
    if (selectedProvider === 'webdav') {
      if (!davAccount) return;
      count = await syncWebDav(api, davAccount);
    } else {
      if (!driveToken) driveToken = await api.driveToken(interactive);
      if (!driveToken) return;
      if (interactive) chooseSyncProvider('google');
      count = await syncProfiles(api, driveToken);
    }
    await refreshProfiles();
    if (interactive) status((selectedProvider === 'webdav' ? 'WebDAV' : 'Google Drive') + ' · профилей: ' + count);
  } catch (error) {
    if (selectedProvider === 'google' && /\(401\)/.test(errorText(error))) driveToken = null;
    if (interactive || (selectedProvider === 'webdav' ? davAccount : driveToken)) status(errorText(error));
  } finally {
    get<HTMLButtonElement>('sync').disabled = false;
    get<HTMLButtonElement>('new').disabled = false;
    get<HTMLButtonElement>('newServerFolder').disabled = false;
    get('profiles').inert = false;
    syncing = false;
    if (queuedSync) {
      queuedSync = false;
      void synchronize(false);
    }
  }
}
window.setInterval(() => { if (!document.hidden) void synchronize(false); }, 15000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void synchronize(false); });
get<HTMLFormElement>('navigation').onsubmit = event => {
  event.preventDefault();
  if (active?.ready) void browse(active, folderInput.value || '.');
};
get('up').onclick = () => {
  if (active?.ready) void browse(active, remote(active.folder, '..'));
};
get('upload').onclick = () => {
  const tab = active;
  if (tab?.ready) void transfer(tab, () => api.upload(tab.id, tab.folder), true);
};
get('mkdir').onclick = () => {
  const tab = active;
  if (!tab?.ready) return;
  const folder = tab.folder;
  void ask('Имя новой папки', 'text').then(name => {
    if (name === undefined) return;
    if (!validName(name)) return status('Недопустимое имя папки');
    return transfer(tab, () => api.mkdir(tab.id, remote(folder, name)), true);
  });
};

renderFiles();
void refreshProfiles().then(async () => {
  try {
    davAccount = await api.webDavAccount();
    if (davAccount && localStorage.getItem(syncPreference) === null) chooseSyncProvider('webdav');
  } catch (error) {
    status(errorText(error));
  }
  return synchronize(false);
}).catch(error => status(errorText(error)));

const updateButton = get<HTMLButtonElement>('updates');
const appVersion = api.appVersion();
void appVersion.then(version => {
  const title = 'SSH Desk ' + version;
  get('appName').textContent = title;
  document.title = title;
}).catch(() => {});
async function updates(interactive: boolean) {
  try {
    const release = await checkRelease(await appVersion);
    updateButton.toggleAttribute('data-available', Boolean(release));
    if (!release) {
      if (interactive) status('Установлена актуальная версия');
      return;
    }
    status('В GitHub доступна версия ' + release);
    if (interactive && await ask('Открыть выпуск ' + release + ' на GitHub?', 'confirm') !== undefined) {
      await api.openRelease();
    }
  } catch (error) {
    if (interactive) status(errorText(error));
  }
}
updateButton.onclick = () => { void updates(true); };
void updates(false);
window.setInterval(() => { if (!document.hidden) void updates(false); }, 60 * 60 * 1000);
