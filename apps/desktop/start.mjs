import { spawn } from 'node:child_process';
import { devApp } from './dev-app.mjs';

const child = spawn(devApp(), ['.', ...process.argv.slice(2)], { stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 1));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
