// macOS, uygulamanın adını ve simgesini paketin kendisinden okur. Geliştirirken de
// "Electron" yerine "WifiAktar" görünsün diye Electron.app'in bir kopyasını hazırlar.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const electron = createRequire(import.meta.url)('electron');
const here = path.dirname(fileURLToPath(import.meta.url));

export function devApp() {
  if (process.platform !== 'darwin') return electron;
  const source = path.resolve(electron, '../../..');
  const dir = path.join(here, '.dev');
  const app = path.join(dir, 'WifiAktar.app');
  const exe = path.join(app, 'Contents/MacOS/Electron');
  const icon = path.join(here, 'assets/icon.icns');
  const stamp = path.join(dir, 'surum');
  const { version } = JSON.parse(readFileSync(path.join(source, '../../package.json'), 'utf8'));
  const want = `1 ${version} ${readFileSync(icon).length}`;
  // Her seferinde yeniden imzalanırsa macOS anahtar zinciri izni tekrar sorar; yalnızca gerekince hazırla.
  if (existsSync(exe) && existsSync(stamp) && readFileSync(stamp, 'utf8') === want) return exe;

  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  execFileSync('/bin/cp', ['-Rc', source, app]);
  const plist = path.join(app, 'Contents/Info.plist');
  for (const [key, value] of Object.entries({
    CFBundleName: 'WifiAktar', CFBundleDisplayName: 'WifiAktar', CFBundleIdentifier: 'com.wifiaktar.desktop.dev', CFBundleIconFile: 'icon.icns',
  })) execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist]);
  // Varsa yeni biçimdeki Electron simgesi bizimkinin önüne geçmesin.
  try { execFileSync('/usr/bin/plutil', ['-remove', 'CFBundleIconName', plist], { stdio: 'ignore' }); } catch {}
  copyFileSync(icon, path.join(app, 'Contents/Resources/icon.icns'));
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', app], { stdio: 'ignore' });
  writeFileSync(stamp, want);
  return exe;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) devApp();
