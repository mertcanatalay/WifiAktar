import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  aad, CHUNK_SIZE, DEFAULT_PORT, fromHex, pack, pairUrl, POLL_MS, toHex, unpack,
  type ErrorCode, type Header, type QueueItem,
} from '@wifi-aktar/shared';
import { nodeCrypto as crypto } from './crypto.ts';
import { mimeOf } from './mime.ts';

interface Device { id: string; clientId: string; name: string; key: string }
interface Outgoing extends QueueItem { deviceId: string; path: string; mtime: number }
export interface Saved { serverId: string; saveDir: string; devices: Device[]; outgoing: Outgoing[] }

export type Status = 'waiting' | 'active' | 'done' | 'cancelled' | 'error';
export interface Transfer {
  id: string; deviceId: string; dir: 'in' | 'out'; name: string; size: number; done: number;
  status: Status; path?: string; error?: string; speed: number;
}
export interface View {
  pairUrl: string; name: string; saveDir: string; hosts: string[]; port: number;
  devices: { id: string; name: string; online: boolean }[]; transfers: Transfer[];
}

interface Session { max: number; seen: Set<number> }
interface Live { sessions: Map<string, Session>; rev: number; wake: Set<() => void>; lastSeen: number }
interface Incoming { part: string; offset: number; t: Transfer; lock: Promise<unknown> }

class Refuse extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message: string) { super(message); this.code = code; }
}

const VIRTUAL = /^(utun|tun|tap|docker|br-|veth|vmnet|vboxnet|bridge|awdl|llw|vEthernet)/i;

const macNames = new Map<string, string>();
/** os.hostname() ağa göre değişip IP adresi döndürebiliyor; Mac'in asıl adını sistemden al. */
function macName(key: 'ComputerName' | 'LocalHostName'): string {
  if (process.platform !== 'darwin') return '';
  let v = macNames.get(key);
  if (v === undefined) {
    try { v = execFileSync('/usr/sbin/scutil', ['--get', key], { encoding: 'utf8', timeout: 2000 }).trim(); } catch { v = ''; }
    macNames.set(key, v);
  }
  return v;
}

export function computerName(): string {
  const h = os.hostname().replace(/\.(local|lan|home)$/, '');
  return macName('ComputerName') || (/^[\d.]*$/.test(h) ? 'Bilgisayar' : h);
}

export function localHosts(): string[] {
  const all = Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
      .map((a) => ({ address: a.address, virtual: VIRTUAL.test(name) })));
  const out = all.sort((a, b) => Number(a.virtual) - Number(b.virtual)).map((a) => a.address).slice(0, 5);
  // IP adresi değişse de Mac bu adla bulunabilir.
  const h = macName('LocalHostName');
  if (h && /^[\w-]+$/.test(h)) out.push(`${h}.local`);
  return out;
}

export function safeName(name: string): string {
  let n = name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/^\.+/, '_').replace(/[. ]+$/, '').trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = `_${n}`;
  const ext = path.extname(n).slice(0, 20);
  let base = n.slice(0, n.length - path.extname(n).length);
  while (Buffer.byteLength(base + ext) > 200) base = base.slice(0, -1);
  return base + ext || 'dosya';
}

export class Hub extends EventEmitter<{ change: []; received: [Transfer]; paired: [string] }> {
  readonly name: string;
  port = 0;
  private data: Saved;
  private save: (s: Saved) => Promise<void>;
  private pairKey = crypto.random(32);
  private live = new Map<string, Live>();
  private incoming = new Map<string, Incoming>();
  private transfers: Transfer[] = [];
  private meters = new Map<string, { at: number; done: number }>();
  private server?: http.Server;
  private saving: Promise<unknown> = Promise.resolve();

  constructor(opts: { name: string; saveDir: string; saved?: Saved; save: (s: Saved) => Promise<void> }) {
    super();
    this.name = opts.name;
    this.save = opts.save;
    this.data = opts.saved ?? { serverId: toHex(crypto.random(8)), saveDir: opts.saveDir, devices: [], outgoing: [] };
    for (const o of this.data.outgoing) this.transfers.push(this.outTransfer(o));
  }

  async start(port = DEFAULT_PORT) {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
    });
    for (const p of port ? [port, port + 1, port + 2, port + 3, 0] : [0]) {
      try {
        await new Promise<void>((resolve, reject) => {
          this.server!.once('error', reject);
          this.server!.listen(p, '0.0.0.0', () => { this.server!.off('error', reject); resolve(); });
        });
        this.port = (this.server.address() as { port: number }).port;
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      }
    }
    throw new Error('Boş port bulunamadı');
  }

  async stop() {
    for (const l of this.live.values()) this.wake(l);
    await new Promise<void>((r) => { this.server?.close(() => r()); this.server?.closeAllConnections(); });
    await this.saving;
  }

  view(): View {
    const hosts = localHosts();
    return {
      pairUrl: pairUrl({ hosts, port: this.port, key: this.pairKey, serverId: this.data.serverId, name: this.name }),
      name: this.name, saveDir: this.data.saveDir, hosts, port: this.port,
      devices: this.data.devices.map((d) => ({ id: d.id, name: d.name, online: this.online(d.id) })),
      transfers: this.transfers,
    };
  }

  // --- Arayüzün çağırdıkları ---

  async sendFiles(deviceId: string, paths: string[]): Promise<string[]> {
    if (!this.data.devices.some((d) => d.id === deviceId)) throw new Error('Cihaz bulunamadı');
    const problems: string[] = [];
    for (const p of paths) {
      const name = path.basename(p);
      try {
        const st = await fs.stat(p);
        if (!st.isFile()) { problems.push(`${name}: klasör gönderilemiyor, zip yapıp deneyebilirsin`); continue; }
        const o: Outgoing = {
          id: toHex(crypto.random(16)), deviceId, path: p, name, size: st.size, mtime: st.mtimeMs, mime: mimeOf(name),
        };
        this.data.outgoing.push(o);
        this.transfers.unshift(this.outTransfer(o));
      } catch {
        problems.push(`${name}: okunamadı`);
      }
    }
    this.bump(deviceId);
    this.persist();
    return problems;
  }

  async cancel(id: string) {
    const t = this.transfers.find((x) => x.id === id);
    if (!t || (t.status !== 'waiting' && t.status !== 'active')) return;
    await this.finish(t, 'cancelled');
  }

  clearFinished() {
    this.transfers = this.transfers.filter((t) => t.status === 'waiting' || t.status === 'active');
    this.emit('change');
  }

  async removeDevice(id: string) {
    for (const t of this.transfers) {
      if (t.deviceId === id && (t.status === 'waiting' || t.status === 'active')) await this.finish(t, 'cancelled');
    }
    this.data.devices = this.data.devices.filter((d) => d.id !== id);
    const l = this.live.get(id);
    this.live.delete(id);
    if (l) this.wake(l);
    this.persist();
  }

  setSaveDir(dir: string) { this.data.saveDir = dir; this.persist(); }

  // --- İç işler ---

  private outTransfer(o: Outgoing): Transfer {
    return { id: o.id, deviceId: o.deviceId, dir: 'out', name: o.name, size: o.size, done: 0, status: 'waiting', path: o.path, speed: 0 };
  }

  private persist() {
    const copy = structuredClone(this.data);
    this.saving = this.saving.then(() => this.save(copy)).catch((e) => console.error('Ayarlar kaydedilemedi:', e));
    this.emit('change');
  }

  private liveOf(id: string): Live {
    let l = this.live.get(id);
    if (!l) this.live.set(id, l = { sessions: new Map(), rev: 1, wake: new Set(), lastSeen: 0 });
    return l;
  }

  private online(id: string) {
    const l = this.live.get(id);
    return !!l && (l.wake.size > 0 || Date.now() - l.lastSeen < 8000);
  }

  private wake(l: Live) { for (const w of [...l.wake]) w(); }
  private bump(id: string) { const l = this.liveOf(id); l.rev++; this.wake(l); }

  private progress(t: Transfer, done: number) {
    const now = Date.now();
    const m = this.meters.get(t.id);
    if (!m || t.status !== 'active') this.meters.set(t.id, { at: now, done });
    else if (now - m.at >= 500) {
      const s = ((done - m.done) * 1000) / (now - m.at);
      t.speed = t.speed ? t.speed * 0.6 + s * 0.4 : s;
      this.meters.set(t.id, { at: now, done });
    }
    t.status = 'active';
    t.done = done;
    this.emit('change');
  }

  private async finish(t: Transfer, status: Status, error?: string) {
    t.status = status;
    t.error = error;
    t.speed = 0;
    this.meters.delete(t.id);
    if (t.dir === 'out') {
      this.data.outgoing = this.data.outgoing.filter((o) => o.id !== t.id);
      this.bump(t.deviceId);
      this.persist();
    } else {
      const inc = this.incoming.get(t.id);
      if (inc && status !== 'done') {
        this.incoming.delete(t.id);
        await inc.lock.catch(() => {});
        await fs.rm(inc.part, { force: true });
      }
      this.emit('change');
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method === 'GET' && req.url === '/ping') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverId: this.data.serverId }));
      return;
    }
    if (req.method !== 'POST' || (req.url !== '/pair' && req.url !== '/x')) { res.writeHead(404).end(); return; }

    const device = this.data.devices.find((d) => d.id === req.headers['x-device']);
    if (req.url === '/x' && !device) { res.writeHead(401, { connection: 'close' }).end(); return; }

    const limit = req.url === '/pair' ? 4096 : CHUNK_SIZE + 65536;
    const parts: Buffer[] = [];
    let total = 0;
    for await (const c of req) {
      total += c.length;
      if (total > limit) { res.writeHead(413, { connection: 'close' }).end(); return; }
      parts.push(c);
    }
    const body = Buffer.concat(parts);
    const reply = (b: Uint8Array) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': b.length }).end(b);
    };

    if (req.url === '/pair') {
      const key = this.pairKey;
      const plain = await crypto.open(key, body, aad.pair).catch(() => null);
      // Anahtar tek kullanımlık: aynı anda gelen ikinci istek kabul edilmez.
      if (!plain || key !== this.pairKey) { res.writeHead(401).end(); return; }
      this.pairKey = crypto.random(32);
      const me = JSON.parse(Buffer.from(plain).toString());
      const dev: Device = {
        id: toHex(crypto.random(8)), clientId: String(me.clientId).slice(0, 64),
        name: String(me.name || 'Telefon').slice(0, 60), key: toHex(crypto.random(32)),
      };
      const old = this.data.devices.find((d) => d.clientId === dev.clientId);
      if (old) {
        // Aynı telefon yeniden eşleşti: bekleyen dosyalarını yeni kimliğe taşı.
        for (const x of [...this.data.outgoing, ...this.transfers]) if (x.deviceId === old.id) x.deviceId = dev.id;
        this.data.devices = this.data.devices.filter((d) => d !== old);
        this.live.delete(old.id);
      }
      this.data.devices.push(dev);
      this.persist();
      this.emit('paired', dev.name);
      reply(await crypto.seal(key, pack({ deviceId: dev.id, key: dev.key, name: this.name }), aad.pairOk));
      return;
    }

    const key = fromHex(device!.key);
    const plain = await crypto.open(key, body, aad.request(device!.id)).catch(() => null);
    if (!plain) { res.writeHead(401).end(); return; }
    const { header, data } = unpack(plain);
    const answer = async (h: Header, d?: Uint8Array) =>
      reply(await crypto.seal(key, pack(h, d), aad.response(device!.id, String(header.rid))));
    try {
      const live = this.liveOf(device!.id);
      const wasOnline = this.online(device!.id);
      const out = await this.run(device!, live, header, data, res, () => {
        live.lastSeen = Date.now();
        if (!wasOnline) this.emit('change');
      });
      await answer(out.header, out.data);
    } catch (e) {
      if (e instanceof Refuse) await answer({ error: e.code, message: e.message });
      else {
        console.error(e);
        await answer({ error: 'io', message: 'Bilgisayar dosyayı işleyemedi' });
      }
    }
  }

  private async run(
    dev: Device, live: Live, h: Header, data: Uint8Array, res: http.ServerResponse, seen: () => void,
  ): Promise<{ header: Header; data?: Uint8Array }> {
    if (h.op === 'hello') {
      const session = toHex(crypto.random(16));
      live.sessions.set(session, { max: 0, seen: new Set() });
      while (live.sessions.size > 4) live.sessions.delete(live.sessions.keys().next().value!);
      return { header: { session, name: this.name, hosts: localHosts() } };
    }

    // Ağdan kaydedilmiş bir isteğin yeniden gönderilmesini engeller.
    const s = live.sessions.get(String(h.session));
    if (!s) throw new Refuse('session', 'Oturum yenilenmeli');
    const seq = h.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= s.max - 256 || s.seen.has(seq)) {
      throw new Refuse('bad', 'Yinelenen istek');
    }
    s.seen.add(seq);
    s.max = Math.max(s.max, seq);
    for (const x of s.seen) if (x <= s.max - 256) s.seen.delete(x);
    seen();

    const id = String(h.id ?? '');
    switch (h.op) {
      case 'poll': {
        if (h.rev === live.rev) {
          await new Promise<void>((resolve) => {
            const done = () => { clearTimeout(t); live.wake.delete(done); res.off('close', done); resolve(); };
            const t = setTimeout(done, POLL_MS);
            live.wake.add(done);
            res.on('close', done);
          });
          if (!res.destroyed) live.lastSeen = Date.now();
          setTimeout(() => this.emit('change'), 8100).unref();
        }
        const queue = this.data.outgoing.filter((o) => o.deviceId === dev.id)
          .map(({ id, name, size, mime }) => ({ id, name, size, mime }));
        return { header: { rev: live.rev, queue } };
      }

      case 'up.begin': return { header: { offset: await this.begin(dev, id, h) } };

      case 'up.chunk': {
        const inc = this.incomingOf(dev, id);
        const job = inc.lock.catch(() => {}).then(async () => {
          if (this.incoming.get(id) !== inc) throw new Refuse('cancelled', 'Bilgisayarda iptal edildi');
          // Yanıtı kaybolmuş bir parça tekrar gelebilir: yazmadan doğru konumu bildir.
          if (h.offset !== inc.offset) return;
          if (!data.length || inc.offset + data.length > inc.t.size) throw new Refuse('bad', 'Dosya boyutu tutmuyor');
          const f = await fs.open(inc.part, 'r+');
          try {
            let n = 0;
            while (n < data.length) n += (await f.write(data, n, data.length - n, inc.offset + n)).bytesWritten;
          } finally { await f.close(); }
          inc.offset += data.length;
          if (inc.t.status === 'active' || inc.t.status === 'waiting') this.progress(inc.t, inc.offset);
        });
        inc.lock = job;
        try { await job; } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOSPC') throw new Refuse('space', 'Bilgisayarda yer kalmadı');
          throw e;
        }
        return { header: { offset: inc.offset } };
      }

      case 'up.end': {
        const old = this.transfers.find((t) => t.id === id && t.deviceId === dev.id);
        if (old?.status === 'done') return { header: { name: path.basename(old.path!) } };
        const inc = this.incomingOf(dev, id);
        await inc.lock.catch(() => {});
        if (this.incoming.get(id) !== inc) {
          if (inc.t.status === 'done') return { header: { name: path.basename(inc.t.path!) } };
          throw new Refuse('cancelled', 'Bilgisayarda iptal edildi');
        }
        if (inc.offset !== inc.t.size) throw new Refuse('bad', 'Dosya eksik geldi');
        const job = this.place(inc);
        inc.lock = job;
        await job;
        this.incoming.delete(id);
        await this.finish(inc.t, 'done');
        this.emit('received', inc.t);
        return { header: { name: path.basename(inc.t.path!) } };
      }

      case 'down.chunk': {
        const o = this.data.outgoing.find((x) => x.id === id && x.deviceId === dev.id);
        if (!o) throw new Refuse('gone', 'Bilgisayarda iptal edildi');
        const { offset, length } = h as { offset: number; length: number };
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 1
          || length > CHUNK_SIZE || offset + length > o.size) throw new Refuse('bad', 'Geçersiz aralık');
        const t = this.transfers.find((x) => x.id === id)!;
        const buf = new Uint8Array(length);
        try {
          const f = await fs.open(o.path, 'r');
          try {
            const st = await f.stat();
            if (st.size !== o.size || st.mtimeMs !== o.mtime) throw new Refuse('changed', 'Dosya bilgisayarda değişti, yeniden gönder');
            let n = 0;
            while (n < length) {
              const r = await f.read(buf, n, length - n, offset + n);
              if (!r.bytesRead) throw new Refuse('changed', 'Dosya bilgisayarda değişti, yeniden gönder');
              n += r.bytesRead;
            }
          } finally { await f.close(); }
        } catch (e) {
          const r = e instanceof Refuse ? e : new Refuse('io', 'Dosya bilgisayarda okunamadı');
          await this.finish(t, 'error', r.message);
          throw r;
        }
        // İstek, önceki parçaların telefona yazıldığını gösterir.
        if (t.status === 'waiting' || t.status === 'active') this.progress(t, offset);
        return { header: {}, data: buf };
      }

      case 'down.done': {
        const o = this.data.outgoing.find((x) => x.id === id && x.deviceId === dev.id);
        const t = this.transfers.find((x) => x.id === id);
        if (o && t) { t.done = t.size; await this.finish(t, 'done'); }
        return { header: {} };
      }

      case 'cancel': {
        const t = this.transfers.find((x) => x.id === id && x.deviceId === dev.id);
        if (t && (t.status === 'waiting' || t.status === 'active')) await this.finish(t, 'cancelled');
        return { header: {} };
      }

      case 'unpair':
        setTimeout(() => void this.removeDevice(dev.id), 200);
        return { header: {} };
    }
    throw new Refuse('bad', 'Bilinmeyen istek');
  }

  private incomingOf(dev: Device, id: string): Incoming {
    const inc = this.incoming.get(id);
    if (inc && inc.t.deviceId === dev.id) return inc;
    if (this.transfers.some((t) => t.id === id && t.status === 'cancelled')) throw new Refuse('cancelled', 'Bilgisayarda iptal edildi');
    throw new Refuse('restart', 'Aktarım yeniden başlatılmalı');
  }

  private async begin(dev: Device, id: string, h: Header): Promise<number> {
    const size = h.size as number;
    if (!/^[0-9a-f]{32}$/.test(id) || !Number.isSafeInteger(size) || size < 0 || typeof h.name !== 'string') {
      throw new Refuse('bad', 'Geçersiz dosya bilgisi');
    }
    const known = this.transfers.find((t) => t.id === id);
    if (known && known.deviceId !== dev.id) throw new Refuse('bad', 'Geçersiz dosya bilgisi');
    if (known?.status === 'done') return size;
    if (known?.status === 'cancelled') throw new Refuse('cancelled', 'Bilgisayarda iptal edildi');
    const active = this.incoming.get(id);
    if (active) return active.offset;

    // Yarım dosya kayıt klasöründe durur; uygulama yeniden açılsa da kaldığı yerden sürer.
    const dir = path.join(this.data.saveDir, '.wifiaktar-yarim');
    await fs.mkdir(dir, { recursive: true });
    const part = path.join(dir, `${dev.clientId.replace(/\W/g, '')}-${id}`);
    let offset = await fs.stat(part).then((s) => s.size, () => 0);
    if (offset > size) { await fs.rm(part); offset = 0; }
    const free = await fs.statfs(dir).then((s) => s.bavail * s.bsize, () => Infinity);
    if (size - offset > free) throw new Refuse('space', 'Bilgisayarda yeterli yer yok');
    await (await fs.open(part, 'a')).close();
    const again = this.incoming.get(id);
    if (again) return again.offset;

    const t: Transfer = { id, deviceId: dev.id, dir: 'in', name: safeName(h.name), size, done: offset, status: 'active', speed: 0 };
    this.incoming.set(id, { part, offset, t, lock: Promise.resolve() });
    this.transfers = [t, ...this.transfers.filter((x) => x.id !== id)];
    this.emit('change');
    return offset;
  }

  /** Var olan dosyanın üzerine yazmadan son yerine taşır. */
  private async place(inc: Incoming) {
    const { name, ext } = path.parse(inc.t.name);
    for (let i = 0; ; i++) {
      const target = path.join(this.data.saveDir, i ? `${name} (${i})${ext}` : inc.t.name);
      try {
        await (await fs.open(target, 'wx')).close();
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw e;
      }
      await fs.rename(inc.part, target);
      inc.t.path = target;
      return;
    }
  }
}
