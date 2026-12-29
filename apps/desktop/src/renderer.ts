import { formatSize } from '@wifi-aktar/shared';
import type { Transfer, View } from './hub.ts';
import type { Api } from './preload.ts';

const api = (window as unknown as { aktar: Api }).aktar;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let view: View & { qr: string };
let selected = '';
let adding = false;
let shownDevices = '';
const rows = new Map<string, HTMLElement>();

const target = () => view?.devices.find((d) => d.id === selected);

function toast(message: string) {
  $('toast').textContent = message;
  $('toast').classList.add('on');
  clearTimeout((toast as any).t);
  (toast as any).t = setTimeout(() => $('toast').classList.remove('on'), 5000);
}

const run = (p: Promise<unknown>) => p.catch((e) => toast(String(e?.message ?? e).replace(/^.*Error: /, '')));

function statusText(t: Transfer): string {
  const phone = view.devices.find((d) => d.id === t.deviceId);
  switch (t.status) {
    case 'waiting': return phone?.online ? 'Sırada' : 'Telefonda uygulama açılınca gidecek';
    case 'active': {
      const left = t.speed > 0 ? Math.ceil((t.size - t.done) / t.speed) : 0;
      const time = left > 90 ? `${Math.round(left / 60)} dk kaldı` : left ? `${left} sn kaldı` : '';
      return [`${formatSize(t.done)} / ${formatSize(t.size)}`, t.speed ? `${formatSize(t.speed)}/sn` : '', time].filter(Boolean).join(', ');
    }
    case 'done': return `${formatSize(t.size)}, ${t.dir === 'in' ? 'geldi' : 'gönderildi'}`;
    case 'cancelled': return 'İptal edildi';
    case 'error': return t.error ?? 'Aktarılamadı';
  }
}

function row(t: Transfer): HTMLElement {
  let el = rows.get(t.id);
  if (!el) {
    el = $<HTMLTemplateElement>('row').content.firstElementChild!.cloneNode(true) as HTMLElement;
    el.querySelector('.cancel')!.addEventListener('click', () => run(api.cancel(t.id)));
    el.querySelector('.reveal')!.addEventListener('click', () => run(api.reveal(t.id)));
    rows.set(t.id, el);
  }
  const phone = view.devices.find((d) => d.id === t.deviceId)?.name ?? 'Kaldırılan cihaz';
  const pct = t.size ? Math.round((t.done / t.size) * 100) : t.status === 'done' ? 100 : 0;
  el.dataset.status = t.status;
  el.querySelector('.dir')!.textContent = t.dir === 'in' ? '↓' : '↑';
  el.querySelector('.dir')!.setAttribute('aria-label', t.dir === 'in' ? 'Telefondan' : 'Telefona');
  el.querySelector('.name')!.textContent = t.name;
  el.querySelector<HTMLElement>('.name')!.title = t.name;
  el.querySelector('.phone')!.textContent = phone;
  el.querySelector('.status')!.textContent = statusText(t);
  const bar = el.querySelector<HTMLProgressElement>('progress')!;
  bar.value = pct;
  bar.setAttribute('aria-label', `${t.name} ilerlemesi`);
  const open = t.status === 'waiting' || t.status === 'active';
  bar.hidden = !open;
  el.querySelector<HTMLElement>('.cancel')!.hidden = !open;
  el.querySelector<HTMLElement>('.reveal')!.hidden = !(t.status === 'done' && t.dir === 'in');
  return el;
}

function renderDevices() {
  const key = JSON.stringify([view.devices, selected]);
  if (key === shownDevices) return;
  shownDevices = key;
  $('devices').replaceChildren(...view.devices.map((d) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.className = 'device';
    b.setAttribute('aria-pressed', String(d.id === selected));
    const n = document.createElement('span');
    n.textContent = d.name;
    const s = document.createElement('small');
    s.textContent = d.online ? 'Bağlı' : 'Uygulama kapalı';
    s.className = d.online ? 'online' : '';
    b.append(n, s);
    b.onclick = () => { selected = d.id; render(view); };
    const x = document.createElement('button');
    x.className = 'quiet';
    x.textContent = 'Kaldır';
    x.setAttribute('aria-label', `${d.name} cihazını kaldır`);
    x.onclick = () => run(api.remove(d.id));
    li.append(b, x);
    return li;
  }));
}

function render(v: typeof view) {
  if (view && v.devices.length > view.devices.length) {
    adding = false;
    selected = v.devices.at(-1)!.id;
  }
  view = v;
  if (!target()) selected = v.devices[0]?.id ?? '';
  const pairing = adding || !v.devices.length;
  $('pairing').hidden = !pairing;
  $('work').hidden = pairing;
  $('side').hidden = !v.devices.length;
  $('back').hidden = !v.devices.length;
  if ($<HTMLImageElement>('qr').src !== v.qr) $<HTMLImageElement>('qr').src = v.qr;
  $('network').textContent = v.hosts.length ? `Bu bilgisayar: ${v.hosts[0]}:${v.port}` : 'Ağ bağlantısı yok. Önce Wi-Fi ağına bağlan.';
  $('folder').textContent = v.saveDir.split(/[/\\]/).slice(-2).join(' / ');
  $('folder').title = v.saveDir;
  $('drop-title').textContent = target() ? `Dosyaları buraya bırak, ${target()!.name} cihazına gitsin` : '';
  renderDevices();
  for (const [id, el] of rows) if (!v.transfers.some((t) => t.id === id)) { el.remove(); rows.delete(id); }
  v.transfers.forEach((t, i) => {
    const el = row(t);
    if ($('transfers').children[i] !== el) $('transfers').insertBefore(el, $('transfers').children[i] ?? null);
  });
  $('empty').hidden = v.transfers.length > 0;
  $('clear').hidden = !v.transfers.some((t) => t.status !== 'waiting' && t.status !== 'active');
}

const report = (problems: string[]) => { if (problems.length) toast(problems.join('\n')); };

$('pick').onclick = () => run(api.pick(selected).then(report));
$('add').onclick = () => { adding = true; render(view); };
$('back').onclick = () => { adding = false; render(view); };
$('copy').onclick = () => run(api.copyLink().then(() => toast('Bağlantı kopyalandı. Tek kullanımlıktır, yalnızca kendi telefonunda aç.')));
$('clear').onclick = () => run(api.clear());
$('open-folder').onclick = () => run(api.openFolder());
$('choose-folder').onclick = () => run(api.chooseFolder());

let depth = 0;
const over = (on: boolean) => $('drop').classList.toggle('over', on);
addEventListener('dragenter', (e) => { e.preventDefault(); depth++; over(true); });
addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; over(false); } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  depth = 0;
  over(false);
  const files = [...(e.dataTransfer?.files ?? [])];
  if (!files.length) return;
  if (!target()) return toast('Önce telefonunu eşleştir');
  run(api.sendDropped(selected, files).then(report));
});

api.onView((v) => render(v as typeof view));
run(api.view().then(render));
