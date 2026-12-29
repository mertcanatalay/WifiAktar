import { build } from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';

mkdirSync('dist', { recursive: true });
const common = { bundle: true, sourcemap: true, logLevel: 'warning' };
const node = { ...common, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'] };
await Promise.all([
  build({ ...node, entryPoints: ['src/main.ts'], outfile: 'dist/main.cjs' }),
  build({ ...node, entryPoints: ['src/preload.ts'], outfile: 'dist/preload.cjs' }),
  build({ ...common, platform: 'browser', format: 'iife', entryPoints: ['src/renderer.ts'], outfile: 'dist/renderer.js' }),
]);
cpSync('ui', 'dist', { recursive: true });
cpSync('assets/icon.png', 'dist/icon.png');
