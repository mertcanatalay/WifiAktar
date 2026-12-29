import {
  aad, CHUNK_SIZE, fromHex, pack, POLL_MS, toHex, unpack, utf8,
  type Crypto, type ErrorCode, type Header, type PairInfo, type QueueItem,
} from './protocol.ts';

export type FetchLike = (url: string, init: any) => Promise<{
  status: number; arrayBuffer(): Promise<ArrayBuffer>; json(): Promise<any>;
}>;

export interface Pairing {
  deviceId: string;
  key: string;
  serverId: string;
  name: string;
  hosts: string[];
  port: number;
}

export interface Source extends QueueItem {
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface Sink {
  /** Daha önce yazılmış bayt sayısı; aktarım buradan sürer. */
  offset: number;
  write(offset: number, data: Uint8Array): Promise<void>;
}

/** Bilgisayarın bilerek verdiği hata. Tekrar denenmez. */
export class RemoteError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
/** Bilgisayar bu telefonu tanımıyor; QR yeniden okutulmalı. */
export class UnpairedError extends Error {}
export class AbortedError extends Error {}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError('İptal edildi'));
    const stop = () => { clearTimeout(t); reject(new AbortedError('İptal edildi')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Dışarıdan gelen iptali ve zaman aşımını tek sinyalde birleştirir. */
async function timed<T>(ms: number, outer: AbortSignal | undefined, run: (s: AbortSignal) => Promise<T>): Promise<T> {
  if (outer?.aborted) throw new AbortedError('İptal edildi');
  const c = new AbortController();
  const stop = () => c.abort();
  const t = setTimeout(stop, ms);
  outer?.addEventListener('abort', stop, { once: true });
  try {
    return await run(c.signal);
  } catch (e) {
    if (outer?.aborted) throw new AbortedError('İptal edildi');
    throw e;
  } finally {
    clearTimeout(t);
    outer?.removeEventListener('abort', stop);
  }
}

/** Promise.any; React Native'de her sürümde bulunmuyor. */
function firstOf<T>(all: Promise<T>[]): Promise<T> {
  return new Promise((resolve, reject) => {
    let left = all.length;
    if (!left) reject(new Error('Adres yok'));
    for (const p of all) p.then(resolve, (e) => { if (!--left) reject(e); });
  });
}

/** Adreslerin hepsini aynı anda dener, doğru bilgisayarın ilk yanıt veren adresini döndürür. */
export async function findHost(fetch: FetchLike, hosts: string[], port: number, serverId: string): Promise<string> {
  try {
    return await firstOf(hosts.map(async (h) => {
      const base = `http://${h}:${port}`;
      const r = await timed(4000, undefined, async (signal) => (await fetch(`${base}/ping`, { signal })).json());
      if (r.serverId !== serverId) throw new Error('Başka bir bilgisayar');
      return base;
    }));
  } catch {
    throw new Error('Bilgisayara ulaşılamadı. İki cihaz da aynı Wi-Fi ağında mı?');
  }
}

export async function pair(
  info: PairInfo, me: { clientId: string; name: string }, fetch: FetchLike, crypto: Crypto,
): Promise<Pairing> {
  const base = await findHost(fetch, info.hosts, info.port, info.serverId);
  const body = await crypto.seal(info.key, utf8(JSON.stringify(me)), aad.pair);
  const r = await timed(10_000, undefined, async (signal) => {
    const res = await fetch(`${base}/pair`, { method: 'POST', body, signal });
    return { status: res.status, body: new Uint8Array(await res.arrayBuffer()) };
  });
  if (r.status !== 200) throw new Error('Bu QR kodun süresi dolmuş. Ekrandaki yeni kodu okut.');
  const { header } = unpack(await crypto.open(info.key, r.body, aad.pairOk));
  return {
    deviceId: String(header.deviceId), key: String(header.key), name: String(header.name),
    serverId: info.serverId, hosts: info.hosts, port: info.port,
  };
}

export class Client {
  pairing: Pairing;
  private fetch: FetchLike;
  private crypto: Crypto;
  private key: Uint8Array;
  private base?: string;
  private session?: string;
  private opening?: Promise<void>;
  private seq = 0;
  /** Bilgisayarın adresleri değişince çağrılır; kaydetmek için. */
  onPairing?: (p: Pairing) => void;

  constructor(pairing: Pairing, fetch: FetchLike, crypto: Crypto) {
    this.pairing = pairing;
    this.fetch = fetch;
    this.crypto = crypto;
    this.key = fromHex(pairing.key);
  }

  private async raw(header: Header, data?: Uint8Array, signal?: AbortSignal, timeout = 30_000) {
    const { deviceId } = this.pairing;
    const rid = toHex(this.crypto.random(8));
    const body = await this.crypto.seal(this.key, pack({ ...header, rid }, data), aad.request(deviceId));
    const res = await timed(timeout, signal, async (s) => {
      const r = await this.fetch(`${this.base}/x`, { method: 'POST', headers: { 'x-device': deviceId }, body, signal: s });
      return { status: r.status, body: new Uint8Array(await r.arrayBuffer()) };
    });
    if (res.status === 401) throw new UnpairedError('Eşleşme geçersiz. QR kodu yeniden okut.');
    if (res.status !== 200) throw new Error(`Beklenmeyen yanıt (${res.status})`);
    const out = unpack(await this.crypto.open(this.key, res.body, aad.response(deviceId, rid)));
    if (out.header.error) throw new RemoteError(out.header.error as ErrorCode, String(out.header.message));
    return out;
  }

  private connect(): Promise<void> {
    this.opening ??= (async () => {
      const { hosts, port, serverId } = this.pairing;
      this.base = await findHost(this.fetch, hosts, port, serverId);
      const { header } = await this.raw({ op: 'hello' });
      this.seq = 0;
      this.session = String(header.session);
      const next = { ...this.pairing, name: String(header.name), hosts: header.hosts as string[] };
      // Az önce çalışan adresi, bilgisayarın listesinde olmasa bile koru.
      const used = this.base.slice(7, this.base.lastIndexOf(':'));
      if (!next.hosts.includes(used)) next.hosts = [...next.hosts, used];
      if (JSON.stringify(next) !== JSON.stringify(this.pairing)) {
        this.pairing = next;
        this.onPairing?.(next);
      }
    })().finally(() => { this.opening = undefined; });
    return this.opening;
  }

  async call(op: string, params: Header = {}, data?: Uint8Array, signal?: AbortSignal, timeout?: number) {
    for (let attempt = 0; ; attempt++) {
      if (!this.session) await this.connect();
      const session = this.session;
      try {
        return await this.raw({ ...params, op, session, seq: ++this.seq }, data, signal, timeout);
      } catch (e) {
        if (e instanceof RemoteError && e.code === 'session' && attempt === 0) {
          if (this.session === session) this.session = undefined;
          continue;
        }
        // Ağ hatası: adres değişmiş olabilir, sonraki çağrı baştan bağlansın.
        if (!(e instanceof RemoteError) && !(e instanceof AbortedError) && this.session === session) this.session = undefined;
        throw e;
      }
    }
  }

  /** Bağlantı koparsa bekleyip yeniden dener. Yaklaşık iki dakika sonra vazgeçer. */
  private async retry(op: string, params: Header, data: Uint8Array | undefined, signal?: AbortSignal) {
    for (let i = 0; ; i++) {
      try {
        return await this.call(op, params, data, signal);
      } catch (e) {
        if (e instanceof RemoteError || e instanceof UnpairedError || e instanceof AbortedError || i >= 20) throw e;
        await sleep(Math.min(500 * 2 ** i, 6000), signal);
      }
    }
  }

  async poll(rev: number, signal?: AbortSignal): Promise<{ rev: number; queue: QueueItem[] }> {
    const { header } = await this.call('poll', { rev }, undefined, signal, POLL_MS + 10_000);
    return { rev: Number(header.rev), queue: header.queue as QueueItem[] };
  }

  async upload(src: Source, onProgress: (done: number) => void, signal?: AbortSignal): Promise<string> {
    const { id, name, size, mime } = src;
    // Bilgisayardaki uygulama aktarım sırasında yeniden açılırsa baştan tanışıp kaldığı yerden sürer.
    for (let restarts = 0; ; restarts++) {
      try {
        let offset = Number((await this.retry('up.begin', { id, name, size, mime }, undefined, signal)).header.offset);
        onProgress(offset);
        while (offset < size) {
          const data = await src.read(offset, Math.min(CHUNK_SIZE, size - offset));
          if (!data.length) throw new Error('Dosya okunamadı veya aktarım sırasında değişti');
          offset = Number((await this.retry('up.chunk', { id, offset }, data, signal)).header.offset);
          onProgress(offset);
        }
        return String((await this.retry('up.end', { id }, undefined, signal)).header.name);
      } catch (e) {
        if (!(e instanceof RemoteError && e.code === 'restart') || restarts >= 10) throw e;
      }
    }
  }

  async download(item: QueueItem, sink: Sink, onProgress: (done: number) => void, signal?: AbortSignal): Promise<void> {
    let offset = sink.offset;
    onProgress(offset);
    while (offset < item.size) {
      const length = Math.min(CHUNK_SIZE, item.size - offset);
      const { data } = await this.retry('down.chunk', { id: item.id, offset, length }, undefined, signal);
      if (data.length !== length) throw new Error('Eksik veri geldi');
      if (signal?.aborted) throw new AbortedError('İptal edildi');
      await sink.write(offset, data);
      offset += length;
      onProgress(offset);
    }
  }

  /** Dosya telefona güvenle yazıldıktan sonra çağrılır; kuyruktan düşer. */
  async received(id: string) { await this.retry('down.done', { id }, undefined); }
  async cancel(id: string) { await this.call('cancel', { id }); }
  async unpair() { await this.call('unpair'); }
}
