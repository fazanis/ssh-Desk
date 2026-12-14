import { build } from 'esbuild';
import { copyFile, readFile } from 'node:fs/promises';

const configPath = process.env.SSH_DESK_GOOGLE_DESKTOP_JSON;
const googleDesktop = configPath
  ? JSON.parse(await readFile(configPath, 'utf8')).installed
  : null;
if (configPath && (!googleDesktop || typeof googleDesktop.client_id !== 'string' ||
    !googleDesktop.client_id.endsWith('.apps.googleusercontent.com') ||
    typeof googleDesktop.client_secret !== 'string' || !googleDesktop.client_secret)) {
  throw new Error('Для сборки нужен OAuth-клиент Google типа Desktop app.');
}
if (process.argv.includes('--require-google') && !googleDesktop) {
  throw new Error('Укажите SSH_DESK_GOOGLE_DESKTOP_JSON перед сборкой установщика.');
}
const credentials = googleDesktop ? {
  client_id: googleDesktop.client_id,
  client_secret: googleDesktop.client_secret,
} : null;

await Promise.all([
  build({ entryPoints: ['src/main.ts', 'src/preload.ts'], outdir: 'dist', bundle: true,
    platform: 'node', external: ['electron', 'ssh2'],
    define: { __GOOGLE_DESKTOP_CLIENT__: JSON.stringify(credentials) } }),
  build({ entryPoints: ['src/renderer.ts'], outdir: 'dist', bundle: true, platform: 'browser' }),
]);
await Promise.all(['index.html', 'style.css'].map(file => copyFile('src/' + file, 'dist/' + file)));
