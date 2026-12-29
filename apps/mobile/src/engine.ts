import Constants from 'expo-constants';
import { fetch as expoFetch } from 'expo/fetch';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { Asset, requestPermissionsAsync } from 'expo-media-library';
import * as SecureStore from 'expo-secure-store';
import { AppState, Platform } from 'react-native';
import {
  AbortedError, CHUNK_SIZE, Client, pair, parsePairUrl, RemoteError, toHex, UnpairedError,
  type FetchLike, type Pairing, type QueueItem,
} from '@wifi-aktar/shared';
import { nativeCrypto } from './crypto';

export type Status = 'waiting' | 'active' | 'saving' | 'done' | 'cancelled' | 'error';
export interface Item {
  id: string; dir: 'in' | 'out'; name: string; size: number; mime: string; done: number; status: Status;
  /** Biten işin sonucu: "Galeriye kaydedildi" gibi. */
  note?: string; uri?: string;
}
export interface State {
  ready: boolean;
  computer?: string;
  link: 'connecting' | 'online' | 'offline' | 'unpaired';
  items: Item[];
  /** Android'de gelen dosyaların yazılacağı, kullanıcının seçtiği klasör. */
  folder?: string;
}
export interface Picked { uri: string; name: string; mime: string }

const http = expoFetch as unknown as FetchLike;
const inbox = () => new Directory(Paths.document, 'Gelenler');
const partial = () => new Directory(Paths.cache, 'yarim');
const isMedia = (mime: string) => /^(image|video)\//.test(mime);

function freeName(dir: Directory, name: string): File {
  const clean = name.replace(/[\u0000-\u001f/\\:]/g, '_').replace(/^\.+/, '_') || 'dosya';
  const dot = clean.lastIndexOf('.');
  const [base, ext] = dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ''];
  for (let i = 0; ; i++) {
    const f = new File(dir, i ? `${base} (${i})${ext}` : clean);
    if (!f.exists) return f;
  }
}

class Engine {
  private state: State = { ready: false, link: 'connecting', items: [] };
  private listeners = new Set<() => void>();
  private client?: Client;
  private pollAbort?: AbortController;
  private aborts = new Map<string, AbortController>();
  private files = new Map<string, File>();
  private busy = { in: false, out: false };
  private started = false;

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  get = () => this.state;
  private set(p: Partial<State>) { this.state = { ...this.state, ...p }; for (const l of this.listeners) l(); }
  private patch(id: string, p: Partial<Item>) {
    this.set({ items: this.state.items.map((i) => (i.id === id ? { ...i, ...p } : i)) });
  }
  private item(id: string) { return this.state.items.find((i) => i.id === id); }

  async start() {
    if (this.started) return;
    this.started = true;
    const [saved, folder] = await Promise.all([
      SecureStore.getItemAsync('pairing').catch(() => null), SecureStore.getItemAsync('folder').catch(() => null),
    ]);
    if (folder) this.set({ folder });
    if (saved) this.use(JSON.parse(saved));
    this.set({ ready: true });
    AppState.addEventListener('change', (s) => {
      if (s === 'active') this.listen();
      else if (s === 'background') this.pollAbort?.abort();
    });
  }

  async pair(url: string) {
    const info = parsePairUrl(url);
    if (!info) throw new Error('Bu bir WifiAktar kodu değil');
    let clientId = await SecureStore.getItemAsync('clientId');
    if (!clientId) await SecureStore.setItemAsync('clientId', clientId = toHex(nativeCrypto.random(16)));
    const name = Constants.deviceName ?? (Platform.OS === 'ios' ? 'iPhone' : 'Android telefon');
    const pairing = await pair(info, { clientId, name }, http, nativeCrypto);
    await SecureStore.setItemAsync('pairing', JSON.stringify(pairing));
    this.use(pairing);
  }

  async unpair() {
    const c = this.client;
    for (const i of this.state.items) if (i.status === 'waiting' || i.status === 'active') this.stopItem(i.id);
    this.pollAbort?.abort();
    this.client = undefined;
    await SecureStore.deleteItemAsync('pairing');
    this.set({ computer: undefined, link: 'connecting' });
    await c?.unpair().catch(() => {});
  }

  private use(p: Pairing) {
    this.client = new Client(p, http, nativeCrypto);
    this.client.onPairing = (next) => {
      void SecureStore.setItemAsync('pairing', JSON.stringify(next));
      this.set({ computer: next.name });
    };
    this.set({ computer: p.name, link: 'connecting' });
    this.listen();
  }

  /** Uygulama açıkken bilgisayarı dinler; yeni dosya gelince indirmeyi başlatır. */
  private async listen() {
    const client = this.client;
    if (!client) return;
    this.pollAbort?.abort();
    const abort = (this.pollAbort = new AbortController());
    let rev = 0;
    while (!abort.signal.aborted) {
      try {
        const r = await client.poll(rev, abort.signal);
        rev = r.rev;
        if (this.state.link !== 'online') this.set({ link: 'online' });
        this.merge(r.queue);
        void this.pump('in');
        void this.pump('out');
      } catch (e) {
        if (abort.signal.aborted || e instanceof AbortedError) return;
        rev = 0;
        if (e instanceof UnpairedError) { this.set({ link: 'unpaired' }); return; }
        this.set({ link: 'offline' });
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
  }

  private merge(queue: QueueItem[]) {
    const known = new Map(this.state.items.map((i) => [i.id, i]));
    const fresh: Item[] = [];
    for (const q of queue) {
      const old = known.get(q.id);
      if (!old) fresh.push({ ...q, dir: 'in', done: 0, status: 'waiting' });
    }
    const waiting = new Set(queue.map((q) => q.id));
    const items = this.state.items.map((i) => {
      if (i.dir !== 'in' || waiting.has(i.id)) return i;
      if (i.status === 'active') this.aborts.get(i.id)?.abort();
      return i.status === 'waiting' || i.status === 'active' ? { ...i, status: 'cancelled' as const, note: 'Bilgisayarda iptal edildi' } : i;
    });
    this.set({ items: [...fresh.reverse(), ...items] });
  }

  send(picked: Picked[]) {
    const items = picked.map((p): Item => {
      const f = new File(p.uri);
      const id = toHex(nativeCrypto.random(16));
      this.files.set(id, f);
      return { id, dir: 'out', name: p.name, mime: p.mime, size: f.size, done: 0, status: 'waiting' };
    });
    this.set({ items: [...items.reverse(), ...this.state.items] });
    void this.pump('out');
  }

  cancel(id: string) {
    this.stopItem(id);
    void this.client?.cancel(id).catch(() => {});
  }

  retry(id: string) {
    this.patch(id, { status: 'waiting', note: undefined });
    void this.pump(this.item(id)!.dir);
  }

  private stopItem(id: string) {
    this.patch(id, { status: 'cancelled', note: 'İptal edildi' });
    this.aborts.get(id)?.abort();
    if (!this.aborts.has(id)) this.drop(id);
  }

  clear() {
    this.set({ items: this.state.items.filter((i) => ['waiting', 'active', 'saving'].includes(i.status)) });
  }

  async chooseFolder() {
    const d = await Directory.pickDirectoryAsync();
    await SecureStore.setItemAsync('folder', d.uri);
    this.set({ folder: d.uri });
  }

  /** Seçicinin önbelleğe aldığı kopyayı siler; özgün dosyaya dokunmaz. */
  private drop(id: string) {
    const f = this.files.get(id);
    this.files.delete(id);
    try { if (f?.uri.startsWith(Paths.cache.uri) && f.exists) f.delete(); } catch {}
  }

  private async pump(dir: 'in' | 'out') {
    if (this.busy[dir]) return;
    this.busy[dir] = true;
    await activateKeepAwakeAsync(dir).catch(() => {});
    try {
      for (;;) {
        // Listede yeni olan üstte durur; gönderim eskiden yeniye gider.
        const next = [...this.state.items].reverse().find((i) => i.dir === dir && i.status === 'waiting');
        if (!next || !this.client || this.state.link === 'unpaired') break;
        const abort = new AbortController();
        this.aborts.set(next.id, abort);
        this.patch(next.id, { status: 'active' });
        try {
          if (dir === 'out') await this.upload(this.client, next, abort.signal);
          else await this.download(this.client, next, abort.signal);
        } catch (e) {
          if (this.item(next.id)?.status !== 'cancelled') {
            const cancelled = e instanceof RemoteError && (e.code === 'cancelled' || e.code === 'gone');
            const message = e instanceof RemoteError || e instanceof UnpairedError ? e.message
              : e instanceof TypeError || /fetch|network|ulaşılamadı/i.test(String(e)) ? 'Bağlantı koptu' : String((e as Error)?.message ?? e);
            this.patch(next.id, cancelled ? { status: 'cancelled', note: 'Bilgisayarda iptal edildi' } : { status: 'error', note: message });
          }
          if (this.item(next.id)?.status === 'cancelled') {
            this.drop(next.id);
            const p = new File(partial(), next.id);
            if (dir === 'in' && p.exists) p.delete();
          }
          if (e instanceof UnpairedError) { this.set({ link: 'unpaired' }); break; }
        } finally {
          this.aborts.delete(next.id);
        }
      }
    } finally {
      this.busy[dir] = false;
      void deactivateKeepAwake(dir).catch(() => {});
    }
  }

  private async upload(client: Client, item: Item, signal: AbortSignal) {
    const file = this.files.get(item.id);
    if (!file?.exists) throw new Error('Dosya artık telefonda yok');
    const handle = file.open(FileMode.ReadOnly);
    try {
      await client.upload({
        id: item.id, name: item.name, size: item.size, mime: item.mime,
        read: (offset, length) => { handle.offset = offset; return handle.readBytes(length); },
      }, (done) => this.patch(item.id, { done }), signal);
    } finally {
      handle.close();
    }
    this.patch(item.id, { status: 'done', done: item.size, note: 'Bilgisayara gönderildi' });
    this.drop(item.id);
  }

  private async download(client: Client, item: Item, signal: AbortSignal) {
    const dir = partial();
    if (!dir.exists) dir.create({ intermediates: true });
    const part = new File(dir, item.id);
    if (!part.exists) part.create();
    // Yarım yazılmış son parçayı saymamak için parça sınırına yuvarla.
    const have = part.size > item.size ? 0 : part.size === item.size ? item.size : Math.floor(part.size / CHUNK_SIZE) * CHUNK_SIZE;
    const handle = part.open(FileMode.ReadWrite);
    try {
      await client.download(item, {
        offset: have,
        write: async (offset, data) => { handle.offset = offset; await handle.writeBytes(data); },
      }, (done) => this.patch(item.id, { done }), signal);
    } finally {
      handle.close();
    }
    if (part.size !== item.size) { part.delete(); throw new Error('Dosya eksik indi, yeniden dene'); }
    this.patch(item.id, { status: 'saving' });
    const saved = await this.store(part, item);
    await client.received(item.id).catch(() => {});
    this.patch(item.id, { status: 'done', done: item.size, ...saved });
  }

  /** Fotoğraf ve videoyu galeriye, diğerlerini dosyalara koyar. */
  private async store(part: File, item: Item): Promise<{ note: string; uri?: string }> {
    const box = inbox();
    if (!box.exists) box.create({ intermediates: true });
    const file = freeName(box, item.name);
    await part.move(file);
    if (isMedia(item.mime)) {
      try {
        if ((await requestPermissionsAsync(true)).granted) {
          await Asset.create(file.uri);
          file.delete();
          return { note: 'Galeriye kaydedildi' };
        }
      } catch (e) {
        console.warn('Galeriye kaydedilemedi:', e);
      }
    }
    if (Platform.OS === 'android' && this.state.folder) {
      try {
        const out = new Directory(this.state.folder).createFile(file.name, item.mime);
        const from = file.open(FileMode.ReadOnly);
        const to = out.open(FileMode.WriteOnly);
        try {
          for (;;) {
            const b = await from.readBytes(CHUNK_SIZE);
            if (!b.length) break;
            await to.writeBytes(b);
          }
        } finally { from.close(); to.close(); }
        file.delete();
        return { note: 'Seçtiğin klasöre kaydedildi' };
      } catch (e) {
        console.warn('Klasöre yazılamadı:', e);
      }
    }
    return { note: Platform.OS === 'ios' ? 'Gelenler klasörüne kaydedildi' : 'Uygulamada duruyor, Paylaş ile kaydet', uri: file.uri };
  }
}

export const engine = new Engine();
