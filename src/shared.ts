export interface Profile {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  key: string;
  folder: string;
  group?: string;
  auth?: 'password' | 'key';
  hasSecret?: boolean;
}

export interface RemoteFile {
  name: string;
  directory: boolean;
  size: number;
}

export type SessionEvent =
  | { kind: 'data'; id: string; data: Uint8Array }
  | { kind: 'closed'; id: string; message: string }
  | { kind: 'progress'; id: string; name: string; bytes: number };

export interface WebDavAccount {
  url: string;
  username: string;
}

export type WebDavRequest =
  | { kind: 'list' }
  | { kind: 'read'; file: string }
  | { kind: 'write'; file: string; content: string };

export interface Api {
  profiles(): Promise<Profile[]>;
  serverFolders(): Promise<string[]>;
  addServerFolder(path: string): Promise<void>;
  moveProfile(id: string, group: string): Promise<void>;
  save(profile: Profile, secret: string, remember: boolean): Promise<Profile>;
  remove(id: string): Promise<void>;
  key(): Promise<string | undefined>;
  connect(profileId: string, id: string, secret: string): Promise<void>;
  close(id: string): Promise<void>;
  input(id: string, data: string): void;
  resize(id: string, cols: number, rows: number): void;
  list(id: string, folder: string): Promise<{ folder: string; files: RemoteFile[] }>;
  upload(id: string, folder: string): Promise<void>;
  download(id: string, path: string): Promise<void>;
  mkdir(id: string, path: string): Promise<void>;
  rename(id: string, from: string, to: string): Promise<void>;
  events(callback: (event: SessionEvent) => void): void;
  driveToken(interactive: boolean): Promise<string | null>;
  webDavAccount(): Promise<WebDavAccount | null>;
  webDavConnect(account: WebDavAccount, password: string): Promise<WebDavAccount>;
  webDavDisconnect(): Promise<void>;
  webDavRequest(request: WebDavRequest): Promise<string>;
  appVersion(): Promise<string>;
  openRelease(): Promise<void>;
}

export function normalizeGroup(path = '') {
  const parts = path.split('/').map(part => part.trim()).filter(Boolean);
  if (parts.length > 12 || parts.some(part => part === '.' || part === '..')) {
    throw new Error('Укажите до 12 уровней папок без «.» и «..»');
  }
  const group = parts.join('/');
  if (group.length > 240) throw new Error('Путь папки слишком длинный');
  return group;
}
