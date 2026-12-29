/** Telefon ve bilgisayarın ortak kullandığı mesaj biçimi. */

export const CHUNK_SIZE = 1024 * 1024;
export const DEFAULT_PORT = 48620;
export const POLL_MS = 20_000;

/** AES-256-GCM. Çıktı: nonce(12) + şifreli veri + etiket(16). */
export interface Crypto {
  seal(key: Uint8Array, data: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  open(key: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  random(length: number): Uint8Array;
}

export interface QueueItem {
  id: string;
  name: string;
  size: number;
  mime: string;
}

export interface PairInfo {
  hosts: string[];
  port: number;
  key: Uint8Array;
  serverId: string;
  name: string;
}

export type ErrorCode = 'session' | 'restart' | 'cancelled' | 'gone' | 'changed' | 'space' | 'bad' | 'io';

export type Header = Record<string, unknown>;

export const utf8 = (s: string) => new TextEncoder().encode(s);
export const text = (b: Uint8Array) => new TextDecoder().decode(b);

export const aad = {
  pair: utf8('wifiaktar:1:pair'),
  pairOk: utf8('wifiaktar:1:pair-ok'),
  request: (device: string) => utf8(`wifiaktar:1:req:${device}`),
  response: (device: string, rid: string) => utf8(`wifiaktar:1:res:${device}:${rid}`),
};

/** [başlık uzunluğu: u32][başlık: JSON][ham veri] */
export function pack(header: Header, data?: Uint8Array): Uint8Array {
  const head = utf8(JSON.stringify(header));
  const out = new Uint8Array(4 + head.length + (data?.length ?? 0));
  new DataView(out.buffer).setUint32(0, head.length);
  out.set(head, 4);
  if (data) out.set(data, 4 + head.length);
  return out;
}

export function unpack(frame: Uint8Array): { header: Header; data: Uint8Array } {
  if (frame.length < 4) throw new Error('Bozuk mesaj');
  const n = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0);
  if (4 + n > frame.length) throw new Error('Bozuk mesaj');
  const header = JSON.parse(text(frame.subarray(4, 4 + n)));
  if (!header || typeof header !== 'object') throw new Error('Bozuk mesaj');
  return { header, data: frame.subarray(4 + n) };
}

export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export function fromHex(s: string): Uint8Array {
  if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new Error('Geçersiz anahtar');
  return Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(i * 2, i * 2 + 2), 16));
}

export function pairUrl(p: PairInfo): string {
  const q = { h: p.hosts.join(','), p: String(p.port), k: toHex(p.key), s: p.serverId, n: p.name };
  return 'wifiaktar://pair?' + Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}

export function parsePairUrl(url: string): PairInfo | null {
  try {
    const m = /^wifiaktar:\/\/pair\/?\?(.+)$/.exec(url.trim());
    if (!m) return null;
    const q = Object.fromEntries(m[1].split('&').map((x) => {
      const i = x.indexOf('=');
      return [x.slice(0, i), decodeURIComponent(x.slice(i + 1))];
    }));
    const hosts = (q.h ?? '').split(',').filter((h: string) => /^[\w.-]+$/.test(h));
    const port = Number(q.p);
    const key = fromHex(q.k ?? '');
    if (!hosts.length || !(port > 0 && port < 65536) || key.length !== 32 || !q.s) return null;
    return { hosts, port, key, serverId: q.s, name: q.n || 'Bilgisayar' };
  } catch {
    return null;
  }
}

export function formatSize(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return `${i && n < 100 ? n.toFixed(1).replace('.', ',') : Math.round(n)} ${units[i]}`;
}
