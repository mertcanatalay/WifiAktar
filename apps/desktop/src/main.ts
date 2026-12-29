import { app, BrowserWindow, clipboard, dialog, ipcMain, Notification, powerSaveBlocker, safeStorage, shell } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import QRCode from 'qrcode';
import { computerName, Hub, type Saved } from './hub.ts';

let win: BrowserWindow | null = null;
let hub: Hub;
let awake: number | null = null;

const stateFile = () => path.join(app.getPath('userData'), 'durum.bin');

async function load(): Promise<Saved | undefined> {
  const raw = await fs.readFile(stateFile()).catch(() => null);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw[0] === 1 ? safeStorage.decryptString(raw.subarray(1)) : raw.subarray(1).toString());
  } catch (e) {
    console.error('Kayıtlı ayarlar okunamadı, yeniden başlanıyor:', e);
    await fs.rename(stateFile(), `${stateFile()}.bozuk`);
    return undefined;
  }
}

/** Eşleşme anahtarları mümkünse işletim sisteminin anahtar zinciriyle şifrelenir. */
async function save(s: Saved) {
  const json = JSON.stringify(s);
  const data = safeStorage.isEncryptionAvailable()
    ? Buffer.concat([Buffer.from([1]), safeStorage.encryptString(json)])
    : Buffer.concat([Buffer.from([0]), Buffer.from(json)]);
  await fs.writeFile(`${stateFile()}.tmp`, data, { mode: 0o600 });
  await fs.rename(`${stateFile()}.tmp`, stateFile());
}

let lastUrl = '';
let lastQr = '';
async function view() {
  const v = hub.view();
  if (v.pairUrl !== lastUrl) {
    lastQr = await QRCode.toDataURL(v.pairUrl, { margin: 1, width: 480, errorCorrectionLevel: 'M' });
    lastUrl = v.pairUrl;
  }
  return { ...v, qr: lastQr };
}

let timer: NodeJS.Timeout | null = null;
function push() {
  timer ??= setTimeout(async () => {
    timer = null;
    const v = await view();
    const busy = v.transfers.some((t) => t.status === 'active');
    if (busy && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension');
    if (!busy && awake !== null) { powerSaveBlocker.stop(awake); awake = null; }
    win?.webContents.send('view', v);
  }, 120);
}

async function pick() {
  const r = await dialog.showOpenDialog(win!, { properties: ['openFile', 'multiSelections'], buttonLabel: 'Gönder' });
  return r.filePaths;
}

function wire() {
  const on = (name: string, fn: (...a: any[]) => unknown) => ipcMain.handle(name, (e, ...a) => {
    if (e.sender !== win?.webContents) throw new Error('Yetkisiz');
    return fn(...a);
  });
  on('view', view);
  on('pick', async (deviceId: string) => {
    const files = await pick();
    return files.length ? hub.sendFiles(deviceId, files) : [];
  });
  on('send', (deviceId: string, files: string[]) => hub.sendFiles(deviceId, files.filter(Boolean)));
  on('cancel', (id: string) => hub.cancel(id));
  on('clear', () => hub.clearFinished());
  on('remove', async (id: string) => {
    const d = hub.view().devices.find((x) => x.id === id);
    if (!d) return;
    const r = await dialog.showMessageBox(win!, {
      type: 'question', buttons: ['Kaldır', 'Vazgeç'], defaultId: 1, cancelId: 1,
      message: `${d.name} kaldırılsın mı?`,
      detail: 'Bekleyen aktarımlar iptal edilir. Yeniden bağlanmak için QR kodu tekrar okutman gerekir.',
    });
    if (r.response === 0) await hub.removeDevice(id);
  });
  on('copy-link', () => clipboard.writeText(hub.view().pairUrl));
  on('open-folder', async () => {
    await fs.mkdir(hub.view().saveDir, { recursive: true });
    await shell.openPath(hub.view().saveDir);
  });
  on('choose-folder', async () => {
    const r = await dialog.showOpenDialog(win!, {
      properties: ['openDirectory', 'createDirectory'], defaultPath: hub.view().saveDir, buttonLabel: 'Buraya kaydet',
    });
    if (r.filePaths[0]) hub.setSaveDir(r.filePaths[0]);
  });
  on('reveal', (id: string) => {
    const t = hub.view().transfers.find((x) => x.id === id);
    if (t?.path) shell.showItemInFolder(t.path);
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { win?.restore(); win?.focus(); });
  app.whenReady().then(async () => {
    hub = new Hub({
      name: computerName(),
      saveDir: process.env.WIFIAKTAR_SAVE_DIR ?? path.join(app.getPath('downloads'), 'WifiAktar'),
      saved: await load(), save,
    });
    await hub.start();
    wire();
    win = new BrowserWindow({
      width: 980, height: 700, minWidth: 720, minHeight: 520, title: 'WifiAktar', show: false,
      icon: path.join(__dirname, 'icon.png'),
      webPreferences: { preload: path.join(__dirname, 'preload.cjs') },
    });
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.once('ready-to-show', () => win?.show());
    win.on('closed', () => { win = null; });
    hub.on('change', push);
    hub.on('received', (t) => {
      if (win?.isFocused()) return;
      const n = new Notification({ title: 'Dosya geldi', body: t.name });
      n.on('click', () => shell.showItemInFolder(t.path!));
      n.show();
    });
    // Ağ değişince QR'daki adresler de yenilensin.
    setInterval(push, 5000);
    await win.loadFile(path.join(__dirname, 'index.html'));
  }).catch((e) => {
    dialog.showErrorBox('WifiAktar açılamadı', String(e?.message ?? e));
    app.exit(1);
  });
  app.on('window-all-closed', () => app.quit());
  let stopped = false;
  app.on('will-quit', (e) => {
    if (stopped || !hub) return;
    e.preventDefault();
    stopped = true;
    // Engellenen bir kapanıştan sonra app.quit() her zaman sonuç vermiyor; doğrudan çık.
    const force = setTimeout(() => app.exit(0), 3000);
    void hub.stop().finally(() => { clearTimeout(force); app.exit(0); });
  });
}
