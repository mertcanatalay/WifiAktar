import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { AbortedError, Client, pair, parsePairUrl, RemoteError, toHex, UnpairedError, type FetchLike, type Pairing } from '@wifi-aktar/shared';
import { nodeCrypto } from '../src/crypto.ts';
import { Hub, safeName, type Saved } from '../src/hub.ts';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const cleanup: (() => Promise<unknown>)[] = [];
after(async () => { for (const c of cleanup) await c(); });

const local = (p: Pairing): Pairing => ({ ...p, hosts: ['127.0.0.1'] });

async function setup(f: FetchLike = fetch as FetchLike) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wifiaktar-'));
  const saveDir = path.join(dir, 'gelen');
  await fs.mkdir(saveDir);
  const box: { saved?: Saved } = {};
  const hub = new Hub({ name: 'Test Mac', saveDir, save: async (s) => { box.saved = s; } });
  await hub.start(0);
  const info = parsePairUrl(hub.view().pairUrl)!;
  info.hosts = ['127.0.0.1'];
  const pairing = await pair(info, { clientId: 'telefon-1', name: 'Test Telefon' }, fetch as FetchLike, nodeCrypto);
  const client = new Client(pairing, f, nodeCrypto);
  cleanup.push(async () => { await hub.stop(); await fs.rm(dir, { recursive: true }); });
  return { dir, saveDir, hub, info, pairing, client, box };
}

const source = (bytes: Uint8Array, name = 'foto.jpg') => ({
  id: toHex(nodeCrypto.random(16)), name, size: bytes.length, mime: 'image/jpeg',
  read: async (o: number, n: number) => bytes.subarray(o, o + n),
});

test('telefondan bilgisayara: içerik aynı, aynı adlı dosya ezilmiyor, boş dosya geçiyor', async () => {
  const { client, saveDir } = await setup();
  const a = randomBytes(3_500_000), b = randomBytes(1000);
  assert.equal(await client.upload(source(a), () => {}), 'foto.jpg');
  assert.equal(await client.upload(source(b), () => {}), 'foto (1).jpg');
  assert.equal(await client.upload(source(new Uint8Array(0), 'boş.txt'), () => {}), 'boş.txt');
  assert.equal(sha(await fs.readFile(path.join(saveDir, 'foto.jpg'))), sha(a));
  assert.equal(sha(await fs.readFile(path.join(saveDir, 'foto (1).jpg'))), sha(b));
});

test('bilgisayardan telefona: bekleyen poll uyanıyor, içerik aynı, kuyruk boşalıyor', async () => {
  const { client, hub, dir, pairing } = await setup();
  const bytes = randomBytes(2_300_000);
  const file = path.join(dir, 'belge.pdf');
  await fs.writeFile(file, bytes);
  const first = await client.poll(0);
  assert.equal(first.queue.length, 0);
  const waiting = client.poll(first.rev);
  await new Promise((r) => setTimeout(r, 100));
  const t0 = Date.now();
  await hub.sendFiles(pairing.deviceId, [file, dir]);
  const { queue } = await waiting;
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(queue.length, 1);
  const got = Buffer.alloc(bytes.length);
  await client.download(queue[0], { offset: 0, write: async (o, d) => { got.set(d, o); } }, () => {});
  assert.equal(sha(got), sha(bytes));
  await client.received(queue[0].id);
  assert.equal((await client.poll(0)).queue.length, 0);
  assert.equal(hub.view().transfers[0].status, 'done');
});

test('kopan bağlantı ve kaybolan yanıtlar dosyayı bozmuyor', async () => {
  let n = 0;
  const flaky: FetchLike = async (url, init) => {
    const k = ++n;
    if (k % 7 === 3) throw new TypeError('ağ koptu');
    const r = await fetch(url, init);
    if (k % 7 === 5) { await r.arrayBuffer(); throw new TypeError('yanıt kayboldu'); }
    return r;
  };
  const { client, saveDir } = await setup(flaky);
  const bytes = randomBytes(6_000_000);
  await client.upload(source(bytes, 'v.mp4'), () => {});
  assert.equal(sha(await fs.readFile(path.join(saveDir, 'v.mp4'))), sha(bytes));
  assert.deepEqual((await fs.readdir(saveDir)).filter((x) => !x.startsWith('.')), ['v.mp4']);
});

test('bilgisayar uygulaması yeniden açılınca aktarım kaldığı yerden sürüyor', async () => {
  const { client, hub, saveDir, box, pairing } = await setup();
  const bytes = randomBytes(5_000_000);
  const src = source(bytes, 'film.mov');
  const c = new AbortController();
  await assert.rejects(client.upload(src, (d) => { if (d >= 2 * 1024 * 1024) c.abort(); }, c.signal), AbortedError);
  await hub.stop();
  const again = new Hub({ name: 'Test Mac', saveDir, saved: box.saved, save: async () => {} });
  await again.start(0);
  cleanup.unshift(() => again.stop());
  const seen: number[] = [];
  await new Client({ ...local(pairing), port: again.port }, fetch as FetchLike, nodeCrypto).upload(src, (d) => seen.push(d));
  assert.ok(seen[0] >= 2 * 1024 * 1024, `baştan başladı: ${seen[0]}`);
  assert.equal(sha(await fs.readFile(path.join(saveDir, 'film.mov'))), sha(bytes));
});

test('aktarım sürerken bilgisayar uygulaması yeniden açılırsa telefon kendiliğinden devam ediyor', async () => {
  const { client, hub, saveDir, box } = await setup();
  const bytes = randomBytes(5_000_000);
  let again: Hub | undefined;
  const src = source(bytes, 'uzun.mov');
  const read = src.read;
  src.read = async (o, n) => {
    if (o >= 2 * 1024 * 1024 && !again) {
      await hub.stop();
      again = new Hub({ name: 'Test Mac', saveDir, saved: box.saved, save: async () => {} });
      await again.start(hub.port);
      cleanup.unshift(() => again!.stop());
    }
    return read(o, n);
  };
  await client.upload(src, () => {});
  assert.equal(sha(await fs.readFile(path.join(saveDir, 'uzun.mov'))), sha(bytes));
});

test('iptal iki yönde çalışıyor ve yarım dosya kalmıyor', async () => {
  const { client, hub, saveDir, dir, pairing } = await setup();
  const src = source(randomBytes(5_000_000));
  await assert.rejects(
    client.upload(src, (d) => { if (d > 1_000_000) void hub.cancel(src.id); }),
    (e: RemoteError) => e.code === 'cancelled');
  assert.deepEqual(await fs.readdir(path.join(saveDir, '.wifiaktar-yarim')), []);
  const file = path.join(dir, 'x.zip');
  await fs.writeFile(file, randomBytes(3_000_000));
  await hub.sendFiles(pairing.deviceId, [file]);
  const [item] = (await client.poll(0)).queue;
  await assert.rejects(
    client.download(item, { offset: 0, write: async () => { await hub.cancel(item.id); } }, () => {}),
    (e: RemoteError) => e.code === 'gone');
});

test('gönderilirken değişen dosya sessizce bozuk gitmiyor', async () => {
  const { client, hub, dir, pairing } = await setup();
  const file = path.join(dir, 'not.txt');
  await fs.writeFile(file, 'ilk hali');
  await hub.sendFiles(pairing.deviceId, [file]);
  await fs.writeFile(file, 'ikinci, daha uzun hali');
  const [item] = (await client.poll(0)).queue;
  await assert.rejects(client.download(item, { offset: 0, write: async () => {} }, () => {}), (e: RemoteError) => e.code === 'changed');
});

test('güvenlik: QR tek kullanımlık, yabancı anahtar ve tekrarlanan istek reddediliyor', async () => {
  const { info, pairing, hub } = await setup();
  await assert.rejects(pair(info, { clientId: 'kötü', name: 'x' }, fetch as FetchLike, nodeCrypto), /süresi dolmuş/);
  const fake = new Client({ ...pairing, key: toHex(nodeCrypto.random(32)) }, fetch as FetchLike, nodeCrypto);
  await assert.rejects(fake.poll(0), UnpairedError);

  const sent: { url: string; init: any }[] = [];
  const spy: FetchLike = (url, init) => { if (url.endsWith('/x')) sent.push({ url, init }); return fetch(url, init); };
  const c = new Client(pairing, spy, nodeCrypto);
  await c.upload(source(randomBytes(500_000), 'gizli-ad.jpg'), () => {});
  assert.ok(sent.every((s) => !Buffer.from(s.init.body).includes('gizli-ad')));
  const before = hub.view().transfers.length;
  for (const s of sent) await fetch(s.url, { ...s.init, signal: undefined });
  assert.equal(hub.view().transfers.length, before);

  await hub.removeDevice(pairing.deviceId);
  await assert.rejects(c.poll(0), UnpairedError);
});

test('zararlı dosya adları klasör dışına çıkamıyor', async () => {
  const { client, saveDir, dir } = await setup();
  const name = await client.upload(source(randomBytes(10), '../../kaçak.sh'), () => {});
  assert.ok((await fs.readdir(saveDir)).includes(name));
  assert.deepEqual(await fs.readdir(dir), ['gelen']);
  for (const n of ['', '..', '.', 'con', 'a/b', 'x'.repeat(400) + '.jpg']) {
    const s = safeName(n);
    assert.ok(s && !/[/\\]/.test(s) && !/^\.+$/.test(s) && s.length <= 220, `${n} -> ${s}`);
  }
});
