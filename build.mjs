import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';

await Promise.all([
  build({ entryPoints: ['src/main.ts', 'src/preload.ts'], outdir: 'dist', bundle: true,
    platform: 'node', external: ['electron', 'ssh2'] }),
  build({ entryPoints: ['src/renderer.ts'], outdir: 'dist', bundle: true, platform: 'browser' }),
]);
await Promise.all(['index.html', 'style.css'].map(file => copyFile('src/' + file, 'dist/' + file)));
