import * as C from './crypto.js';
import { kv, contacts, messages, files, wipeAll } from './store.js';
import * as M from './media.js';
import { Net } from './net.js';
import { initCalls, startCall, onSignal } from './calls.js';

const $ = (id) => document.getElementById(id);
const isNative = !!window.Capacitor?.isNativePlatform?.();
if (isNative) document.documentElement.classList.add('native');

const state = {
  me: null,          // { name, ecdh, sign, avatar }
  identity: null,    // CryptoKey-пары
  net: null,
  assets: { avatars: [], backgrounds: [], themes: [] },
  contacts: new Map(),
  active: null,      // имя открытого собеседника
  settings: { theme: 'sunset', bg: 'sunset' },
  presence: new Map(),
  myFp: '',
  iceServers: [],
  tab: 'chats',
};
const isGroup = (c) => !!c?.kind;
const gkey = (id) => 'g:' + id;
const titleOf = (c) => (isGroup(c) ? c.title : c.name);

// ---------------- утилиты интерфейса ----------------
const SVGNS = 'http://www.w3.org/2000/svg';
// иконка из спрайта Lucide в index.html
function icon(name, cls = '') {
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVGNS, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null) el.append(k);
  return el;
}

let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
}

function hashHue(s) {
  let x = 0;
  for (const ch of s) x = (x * 31 + ch.codePointAt(0)) >>> 0;
  return x % 360;
}

// Фото-аватарки: «ph-<версия>», загружаются с сервера и кэшируются на устройстве.
const photoMem = new Map();
async function getPhoto(key, ver) {
  const id = `${key}@${ver}`;
  if (photoMem.has(id)) return photoMem.get(id);
  const p = (async () => {
    const cached = await kv.get('photo:' + key);
    if (cached?.ver === ver) return cached.url;
    const { data } = await state.net.request({ t: 'photo.get', key });
    const url = 'data:image/jpeg;base64,' + data;
    await kv.set('photo:' + key, { ver, url });
    return url;
  })();
  photoMem.set(id, p);
  p.catch(() => photoMem.delete(id));
  return p;
}

function renderAvatar(el, name, avatarId, photoKey) {
  el.replaceChildren();
  el.style.background = '';
  if (typeof avatarId === 'string' && avatarId.startsWith('ph-')) {
    const ver = Number(avatarId.slice(3));
    const hue = hashHue(name || '?');
    el.style.background = `linear-gradient(135deg, hsl(${hue} 70% 55%), hsl(${(hue + 50) % 360} 70% 42%))`;
    el.append((name || '?')[0].toUpperCase());
    const want = el.dataset.ph = `${photoKey || 'u:' + name}@${ver}`;
    getPhoto(photoKey || 'u:' + name, ver).then((url) => {
      if (el.dataset.ph !== want) return;
      const badge = el.querySelector('.av-badge');
      el.style.background = '';
      el.replaceChildren(h('img', { src: url, alt: '' }), badge || '');
    }).catch(() => {});
    return;
  }
  delete el.dataset.ph;
  const a = state.assets.avatars.find((v) => v.id === avatarId);
  if (a) {
    el.append(h('img', { src: 'assets/' + a.file, alt: '' }));
  } else {
    const hue = hashHue(name || '?');
    el.style.background = `linear-gradient(135deg, hsl(${hue} 70% 55%), hsl(${(hue + 50) % 360} 70% 42%))`;
    el.append((name || '?')[0].toUpperCase());
  }
}

const timeFmt = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long' });
function shortTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  return d.toDateString() === now.toDateString() ? timeFmt.format(d) : dayFmt.format(d);
}

// ---------------- оформление ----------------
function applyLook() {
  document.documentElement.dataset.theme = state.settings.theme;
  const bg = state.assets.backgrounds.find((b) => b.id === state.settings.bg);
  const root = document.documentElement.style;
  if (bg?.file) {
    root.setProperty('--chat-bg-image', `url("../assets/${bg.file}")`);
    root.setProperty('--chat-bg-size', bg.tile ? 'auto' : 'cover');
    root.setProperty('--chat-bg-repeat', bg.tile ? 'repeat' : 'no-repeat');
  } else {
    root.setProperty('--chat-bg-image', 'none');
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  meta.content = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#140c10';
}

async function saveSettings() {
  await kv.set('settings', state.settings);
  applyLook();
}

// ---------------- адрес сервера ----------------
function wsUrl(server) {
  const u = new URL(server);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = u.pathname.replace(/\/$/, '') + '/ws';
  return u.toString();
}

// основной сервер (Cloudflare Workers) — для Android-приложения
const MAIN_SERVER = 'https://kamera.matreshka.workers.dev';

function defaultServer() {
  if (!isNative && /^https?:$/.test(location.protocol)) return location.origin;
  return MAIN_SERVER;
}

// ---------------- старт ----------------
async function boot() {
  try {
    state.assets = await (await fetch('assets/assets.json', { cache: 'no-cache' })).json();
  } catch { /* без ассетов работаем на встроенных аватарках */ }
  state.settings = { ...state.settings, ...((await kv.get('settings')) || {}) };
  applyLook();

  const identity = await kv.get('identity');
  const inv = parseInvite(location.hash);
  if (inv && !identity) { await kv.set('pendingInvite', inv); history.replaceState(null, '', location.pathname); }
  const join = parseJoin(location.hash);
  if (join && !identity) { await kv.set('pendingJoin', join); history.replaceState(null, '', location.pathname); }
  if (!identity) return showSetup();

  state.identity = identity;
  state.me = await kv.get('me');
  for (const c of await contacts.all()) state.contacts.set(c.name, c);
  if (await kv.get('pin')) return showLock('unlock', startApp);
  startApp();
}

async function startApp() {
  state.myFp = await C.keyFingerprint(state.me);
  showMain();
  if (!state.net) connect(await kv.get('server'));
}

// ---------------- вход / регистрация ----------------
let setupMode = 'login';
function setMode(mode) {
  setupMode = mode;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.mode === mode));
  const reg = mode === 'register';
  $('setup-pass2-row').hidden = !reg;
  $('setup-hint').hidden = !reg;
  $('setup-pass2').required = reg;
  $('setup-pass').autocomplete = reg ? 'new-password' : 'current-password';
  $('setup-submit').textContent = reg ? 'Создать аккаунт' : 'Войти';
  $('setup-error').textContent = '';
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => setMode(t.dataset.mode)));

function showSetup() {
  $('setup').hidden = false;
  $('main').hidden = true;
  $('lock').hidden = true;
  const def = defaultServer();
  $('setup-server').value = def;
  $('setup-server-row').hidden = !!def;
  setMode('login');
  $('setup-name').focus();
}

// Временное соединение: получить nonce от сервера.
function openTemp(server) {
  const net = new Net(wsUrl(server));
  const nonce = new Promise((resolve, reject) => {
    net.on('challenge', (m) => resolve(m.nonce));
    net.on('close', () => reject(new Error('Не удалось подключиться к серверу')));
    net.connect();
  });
  return { net, nonce };
}

$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('setup-error');
  err.textContent = '';
  const name = $('setup-name').value.trim().toLowerCase();
  const pass = $('setup-pass').value;
  const reg = setupMode === 'register';
  if (pass.length < 8) { err.textContent = 'Пароль — не меньше 8 символов'; return; }
  if (reg && pass !== $('setup-pass2').value) { err.textContent = 'Пароли не совпадают'; return; }
  let server = $('setup-server').value.trim() || defaultServer();
  if (!server) { err.textContent = 'Укажите адрес сервера'; $('setup-server-row').hidden = false; return; }
  if (!/^https?:\/\//.test(server)) server = 'https://' + server;
  try { new URL(server); } catch { err.textContent = 'Некорректный адрес сервера'; return; }

  const btn = $('setup-submit');
  btn.disabled = true;
  btn.textContent = reg ? 'Создаю ключи…' : 'Проверяю пароль…';
  let net;
  try {
    const t = openTemp(server);
    net = t.net;
    const nonce = await t.nonce;
    let raw, me;
    if (reg) {
      raw = await C.generateIdentity();
      const salt = C.randomSalt();
      const pk = await C.passwordKeys(pass, salt);
      const backup = await C.sealBackup(pk.encKey, name, raw);
      await net.request({
        t: 'register', name, ecdh: raw.ecdhPub, sign: raw.signPub, sig: await C.signNonceRaw(raw, nonce),
        salt, iter: C.PBKDF2_ITER, auth: pk.auth, backup,
      }, 30000);
      me = { name, ecdh: raw.ecdhPub, sign: raw.signPub, avatar: '' };
    } else {
      const { salt, iter } = await net.request({ t: 'prelogin', name });
      const pk = await C.passwordKeys(pass, salt, iter);
      const res = await net.request({ t: 'plogin', name, auth: pk.auth }, 30000);
      try { raw = await C.openBackup(pk.encKey, name, res.backup); }
      catch { throw new Error('Не удалось расшифровать ключи'); }
      me = res.user;
    }
    net.close();
    state.identity = await C.importIdentity(raw);
    raw = null;
    state.me = me;
    await kv.set('identity', state.identity);
    await kv.set('me', state.me);
    await kv.set('server', server);
    $('setup-pass').value = $('setup-pass2').value = '';
    $('setup').hidden = true;
    startApp();
    setTimeout(() => $('dlg-pin-offer').showModal(), 400);
  } catch (ex) {
    net?.close();
    err.textContent = ex.message || String(ex);
  } finally {
    btn.disabled = false;
    btn.textContent = reg ? 'Создать аккаунт' : 'Войти';
  }
});

$('dlg-pin-offer').addEventListener('close', () => {
  if ($('dlg-pin-offer').returnValue === 'yes') showLock('set1');
});

// ---------------- пин-код ----------------
const PIN_LEN = 4, PIN_TRIES = 10;
const lock = { mode: 'unlock', entry: '', first: '', done: null };

function showLock(mode, done) {
  lock.mode = mode; lock.entry = ''; lock.first = '';
  if (done) lock.done = done;
  $('lock').hidden = false;
  $('lock-error').textContent = '';
  renderLock();
}

function hideLock() {
  $('lock').hidden = true;
  const d = lock.done; lock.done = null;
  d?.();
}

function renderLock() {
  $('lock-title').textContent = { unlock: 'Введите пин-код', set1: 'Придумайте пин-код', set2: 'Повторите пин-код' }[lock.mode];
  $('lock-alt').textContent = lock.mode === 'unlock' ? 'Выйти' : 'Отмена';
  [...$('pin-dots').children].forEach((d, i) => d.classList.toggle('on', i < lock.entry.length));
}

function shake() {
  const d = $('pin-dots');
  d.classList.remove('shake'); void d.offsetWidth; d.classList.add('shake');
  navigator.vibrate?.(120);
}

async function pinDigit(k) {
  if (k === 'del') { lock.entry = lock.entry.slice(0, -1); return renderLock(); }
  if (lock.entry.length >= PIN_LEN) return;
  lock.entry += k;
  renderLock();
  if (lock.entry.length < PIN_LEN) return;

  const entry = lock.entry;
  if (lock.mode === 'set1') {
    lock.first = entry; lock.entry = ''; lock.mode = 'set2';
    return setTimeout(renderLock, 150);
  }
  if (lock.mode === 'set2') {
    if (entry !== lock.first) {
      shake(); $('lock-error').textContent = 'Не совпало, попробуйте ещё раз';
      lock.mode = 'set1'; lock.entry = ''; lock.first = '';
      return setTimeout(renderLock, 300);
    }
    const salt = C.randomSalt();
    await kv.set('pin', { salt, hash: await C.pinHash(entry, salt), fails: 0 });
    toast('Пин-код установлен');
    renderPinSettings();
    return hideLock();
  }
  // unlock
  const pin = await kv.get('pin');
  if (pin && (await C.pinHash(entry, pin.salt)) === pin.hash) {
    pin.fails = 0; await kv.set('pin', pin);
    return hideLock();
  }
  pin.fails = (pin.fails || 0) + 1;
  await kv.set('pin', pin);
  lock.entry = '';
  shake();
  const left = PIN_TRIES - pin.fails;
  if (left <= 0) { await logout(); return; }
  $('lock-error').textContent = left <= 3 ? `Неверный пин-код. Осталось попыток: ${left}` : 'Неверный пин-код';
  setTimeout(renderLock, 300);
}

$('keypad').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || b.id === 'lock-alt') return;
  pinDigit(b.dataset.k || b.textContent.trim());
});
$('lock-alt').addEventListener('click', async () => {
  if (lock.mode === 'unlock') {
    if (confirm('Забыли пин-код? Выйдите и войдите снова по логину и паролю. История переписки на этом устройстве будет удалена.')) await logout();
  } else { lock.done = null; $('lock').hidden = true; }
});
document.addEventListener('keydown', (e) => {
  if ($('lock').hidden) return;
  if (/^[0-9]$/.test(e.key)) pinDigit(e.key);
  else if (e.key === 'Backspace') pinDigit('del');
});

// Автоблокировка: если приложение было свёрнуто дольше 2 минут.
let hiddenAt = 0;
document.addEventListener('visibilitychange', async () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (state.me && hiddenAt && Date.now() - hiddenAt > 120e3 && (await kv.get('pin')) && $('lock').hidden) showLock('unlock');
});

async function renderPinSettings() {
  const has = !!(await kv.get('pin'));
  $('pin-set-btn').textContent = has ? 'Сменить пин-код' : 'Поставить пин-код';
  $('pin-off-btn').hidden = !has;
}
$('pin-set-btn').addEventListener('click', () => showLock('set1'));
$('pin-off-btn').addEventListener('click', async () => { await kv.del('pin'); toast('Пин-код выключен'); renderPinSettings(); });

async function logout() {
  state.net?.close();
  await wipeAll();
  location.reload();
}

// ---------------- соединение ----------------
function setConn(status) {
  const el = $('conn');
  el.dataset.s = status;
  el.title = { on: 'В сети', off: 'Нет соединения', wait: 'Подключение…' }[status];
}

function connect(server) {
  state.server = server;
  const net = new Net(wsUrl(server));
  state.net = net;
  setConn('wait');
  net.on('challenge', async (m) => {
    try {
      await net.request({ t: 'login', name: state.me.name, sig: await C.signNonce(state.identity, m.nonce) });
    } catch (e) {
      if (e.code === 'banned') { net.close(); setConn('off'); showBanned(e.message); return; }
      toast('Вход не удался: ' + e.message);
    }
  });
  net.on('ready', (m) => {
    setConn('on');
    state.iceServers = Array.isArray(m.iceServers) ? m.iceServers : [];
    updateMe(m.me);
    flushOutbox();
    if (state.active && !state.active.startsWith('g:')) watchPresence(state.active);
    syncGroups().finally(handlePendingInvite);
  });
  net.on('g.update', (m) => upsertGroup(m.group));
  net.on('g.gone', (m) => groupGone(m.id, m.kicked));
  net.on('g.post', (m) => onPost(m.g, m.post));
  net.on('call', (m) => onSignal(m));
  net.on('me', (m) => updateMe(m.me));
  net.on('kicked', (m) => { net.close(); setConn('off'); showBanned(m.msg); });
  net.on('presence', (p) => { state.presence.set(p.name, p); if (p.name === state.active) renderPeerStatus(state.contacts.get(p.name)); });
  net.on('close', () => setConn('off'));
  net.on('msg', onIncoming);
  net.on('delivered', async (m) => {
    const msg = await messages.get(m.id);
    if (msg && msg.dir === 'out') { msg.status = 'delivered'; await messages.put(msg); updateBubble(msg); }
  });
  net.connect();
}

function updateMe(me) {
  if (!me) return;
  const avatarChanged = me.avatar !== state.me.avatar;
  Object.assign(state.me, me);
  kv.set('me', state.me);
  if (avatarChanged) renderMe();
  if (state.tab === 'settings' && 'referrals' in me) renderSettings();
  $('admin-row').hidden = !state.me.admin;
}

function showBanned(msg) {
  $('main').hidden = true;
  $('setup').hidden = false;
  showSetup();
  $('setup-error').textContent = msg || 'Аккаунт заблокирован';
}

// ---------------- контакты ----------------
async function fetchUser(name) {
  const { user } = await state.net.request({ t: 'lookup', name });
  return user;
}

// Контакт по ссылке-приглашению / QR. fp — отпечаток ключей из ссылки:
// если не совпал — сервер подменил ключи; если совпал и код отсканирован
// при встрече — ключи считаются проверенными.
async function contactByInvite(token, fp, viaQR) {
  const { user: u } = await state.net.request({ t: 'lookup', invite: token });
  if (u.name === state.me.name) throw new Error('Это ваша собственная ссылка');
  if (fp && (await C.keyFingerprint(u)) !== fp) throw new Error('Ключи не совпадают с приглашением — возможна подмена. Чат не создан.');
  let c = state.contacts.get(u.name);
  if (!c) c = { name: u.name, ecdh: u.ecdh, sign: u.sign, avatar: u.avatar, verified: false, lastTs: Date.now(), last: '', unread: 0 };
  else if (c.ecdh !== u.ecdh || c.sign !== u.sign) c.pending = { ecdh: u.ecdh, sign: u.sign };
  if (fp && viaQR) { if (c.pending) { Object.assign(c, c.pending); delete c.pending; } c.verified = true; }
  c.avatar = u.avatar;
  state.contacts.set(c.name, c);
  await contacts.put(c);
  return c;
}

function parseInvite(text) {
  const m = String(text).match(/[#&?]invite=([A-Za-z0-9_-]{8,40})(?:&k=([A-Za-z0-9_-]{8,40}))?/);
  return m && { token: m[1], fp: m[2] || '' };
}

function myInviteLink() {
  const base = /^https?:/.test(state.server) ? new URL(state.server).origin + '/' : location.origin + '/';
  return `${base}#invite=${state.me.invite}&k=${state.myFp}`;
}

async function handlePendingInvite() {
  const join = parseJoin(location.hash) || (await kv.get('pendingJoin'));
  if (join) {
    history.replaceState(null, '', location.pathname + location.search);
    await kv.del('pendingJoin');
    openByJoinLink(join).catch((e) => toast(e.message));
    return;
  }
  const inv = parseInvite(location.hash) || (await kv.get('pendingInvite'));
  if (!inv) return;
  history.replaceState(null, '', location.pathname + location.search);
  await kv.del('pendingInvite');
  try { const c = await contactByInvite(inv.token, inv.fp, false); openChat(c.name); }
  catch (e) { toast(e.message); }
}

function watchPresence(name) {
  state.net?.request({ t: 'presence', name }).then((p) => {
    state.presence.set(name, p);
    if (state.active === name) renderPeerStatus(state.contacts.get(name));
  }).catch(() => {});
}

function presenceText(p) {
  if (!p || p.hidden) return '';
  if (p.online) return 'в сети';
  if (!p.lastSeen) return '';
  const d = Date.now() - p.lastSeen;
  if (d < 60e3) return 'был(а) только что';
  if (d < 3600e3) return `был(а) ${Math.floor(d / 60e3)} мин назад`;
  if (new Date(p.lastSeen).toDateString() === new Date().toDateString()) return `был(а) в ${timeFmt.format(p.lastSeen)}`;
  return `был(а) ${dayFmt.format(p.lastSeen)}`;
}

// Получаем ключи собеседника. Первый раз доверяем (TOFU) и запоминаем.
// Если сервер потом отдаст ДРУГИЕ ключи — показываем предупреждение.
// hidden — контакт нужен только ради ключей (участник группы), в списке чатов не показываем.
async function ensureContact(name, { fresh = false, hidden = false } = {}) {
  let c = state.contacts.get(name);
  if (c && !fresh) return c;
  const u = await fetchUser(name);
  if (!c) {
    c = { name, ecdh: u.ecdh, sign: u.sign, avatar: u.avatar, verified: false, lastTs: Date.now(), last: '', unread: 0, hidden };
  } else {
    c.avatar = u.avatar;
    if (c.ecdh !== u.ecdh || c.sign !== u.sign) {
      c.pending = { ecdh: u.ecdh, sign: u.sign }; // новые ключи ждут подтверждения
    }
  }
  state.contacts.set(name, c);
  await contacts.put(c);
  return c;
}

function renderMe() {
  renderAvatar($('me-avatar'), state.me.name, state.me.avatar);
  $('me-name').textContent = state.me.name;
}

function chatAvatar(el, c) {
  if (isGroup(c)) renderAvatar(el, c.title, c.photo ? 'ph-' + c.photo : '', 'g:' + c.id);
  else renderAvatar(el, c.name, c.avatar);
  if (isGroup(c)) el.append(h('span', { class: 'av-badge' }, icon(c.kind === 'channel' ? 'megaphone' : 'users')));
}

function renderList() {
  const list = $('chat-list');
  const items = [...state.contacts.values()].filter((c) => !c.hidden && !(isGroup(c) && !c.member && !c.last && c.name !== state.active)).sort((a, b) => b.lastTs - a.lastTs);
  $('chat-empty').hidden = items.length > 0;
  list.replaceChildren(...items.map((c) => {
    const av = h('span', { class: 'avatar' });
    chatAvatar(av, c);
    return h('button', { class: 'chat-item' + (c.name === state.active ? ' active' : ''), 'data-name': c.name, onclick: () => openChat(c.name) },
      av,
      h('span', { class: 'ci-body' },
        h('span', { class: 'ci-top' },
          h('span', { class: 'ci-name' }, titleOf(c), c.verified ? h('span', { class: 'badge-ok', title: 'Ключи проверены' }, icon('shield-check')) : null),
          h('span', { class: 'ci-time' }, c.last ? shortTime(c.lastTs) : '')),
        h('span', { class: 'ci-bottom' },
          h('span', { class: 'ci-last' }, c.last || 'Нет сообщений'),
          c.unread ? h('span', { class: 'ci-unread' }, String(c.unread)) : null)));
  }));
  const total = items.reduce((s, c) => s + (c.unread || 0), 0);
  document.title = total ? `(${total}) Матрёшка` : 'Матрёшка';
  $('tab-unread').hidden = !total;
  $('tab-unread').textContent = total > 99 ? '99+' : String(total);
}

function showMain() {
  $('setup').hidden = true;
  $('main').hidden = false;
  renderMe();
  renderList();
}

// ---------------- чат ----------------
async function openChat(name) {
  state.active = name;
  const c = state.contacts.get(name);
  c.unread = 0;
  if (c.hidden) c.hidden = false;
  contacts.put(c);
  setTab('chats');
  document.body.classList.add('in-chat');
  $('chat-placeholder').hidden = true;
  $('chat-view').hidden = false;
  renderHeader(c);
  renderList();
  if (!isGroup(c)) watchPresence(name);
  else if (c.kind === 'channel' && c.open) loadPosts(c);

  const box = $('messages');
  box.replaceChildren();
  let lastDay = '';
  for (const m of await messages.forPeer(name)) {
    const day = new Date(m.ts).toDateString();
    if (day !== lastDay) { box.append(h('div', { class: 'day' }, dayFmt.format(m.ts))); lastDay = day; }
    box.append(bubble(m));
  }
  box.scrollTop = box.scrollHeight;
  if (matchMedia('(min-width: 760px)').matches) $('input').focus();

  // Обновим ключи/аватарку собеседника в фоне
  if (state.net?.isOpen && !isGroup(c)) ensureContact(name, { fresh: true }).then((cc) => {
    if (state.active === name) { renderAvatar($('peer-avatar'), cc.name, cc.avatar); renderPeerStatus(cc); }
    renderList();
  }).catch(() => {});
}

function renderHeader(c) {
  chatAvatar($('peer-avatar'), c);
  $('peer-name').textContent = titleOf(c);
  const g = isGroup(c);
  $('call-audio-btn').hidden = $('call-video-btn').hidden = $('verify-btn').hidden = g;
  $('info-btn').hidden = !g;
  if (g) {
    $('key-warning').hidden = true;
    const n = c.count || 0;
    const what = c.kind === 'channel' ? `${c.open ? 'открытый' : 'закрытый'} канал · ${plural(n, 'подписчик', 'подписчика', 'подписчиков')}`
      : `${c.open ? 'открытая' : 'закрытая'} группа · ${plural(n, 'участник', 'участника', 'участников')}`;
    $('peer-status').replaceChildren(icon(c.kind === 'channel' && c.open ? 'globe' : 'lock'), ' ' + what);
    $('peer-status').classList.remove('online');
    const canWrite = c.member && (c.kind === 'group' || c.role === 'owner' || c.role === 'admin');
    $('composer').hidden = !canWrite;
    $('join-bar').hidden = !!c.member || !!c.left && !c.open;
    $('join-btn').textContent = c.kind === 'channel' ? 'Подписаться' : 'Вступить';
    $('readonly-bar').hidden = canWrite || !c.member;
    if (c.left && !c.member) { $('readonly-bar').hidden = false; $('readonly-bar').textContent = c.kicked ? 'Вас удалили из группы' : 'Вы вышли из группы'; }
    else $('readonly-bar').textContent = 'Писать в канал могут только админы';
  } else {
    $('composer').hidden = false;
    $('join-bar').hidden = $('readonly-bar').hidden = true;
    renderPeerStatus(c);
  }
}

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  return `${n} ${m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many}`;
}

function renderPeerStatus(c) {
  if (!c || isGroup(c)) return;
  const pt = presenceText(state.presence.get(c.name));
  const st = $('peer-status');
  st.replaceChildren(...(pt ? [pt] : [icon(c.verified ? 'shield-check' : 'lock'), c.verified ? ' Ключи проверены' : ' Ключи не проверены']));
  st.classList.toggle('online', pt === 'в сети');
  $('verify-btn').classList.toggle('ok', !!c.verified);
  const w = $('key-warning');
  if (c.pending) {
    w.hidden = false;
    w.replaceChildren(
      h('b', {}, 'Ключи собеседника изменились. '),
      'Возможно, он переустановил приложение — или кто-то пытается перехватить переписку. Сверьте код безопасности, прежде чем писать. ',
      h('button', { class: 'btn sm', type: 'button', onclick: () => openVerify(true) }, 'Проверить'));
  } else w.hidden = true;
}

function bubble(m) {
  const conv = state.contacts.get(m.peer);
  const showFrom = m.dir === 'in' && m.from && conv?.kind === 'group';
  const status = m.dir === 'out' ? h('span', { class: 'st', 'data-s': m.status, title: { sending: 'Отправляется', sent: 'Отправлено', delivered: 'Доставлено', failed: 'Не отправлено' }[m.status] || '' }, { sending: icon('clock'), sent: icon('check'), delivered: icon('check-check'), failed: icon('circle-alert') }[m.status] || '') : null;
  return h('div', { class: `msg ${m.dir}` + (m.bad ? ' bad' : ''), id: 'm-' + m.id },
    showFrom ? h('button', { type: 'button', class: 'from', style: `color: hsl(${hashHue(m.from)} 75% 68%)`, onclick: () => openDM(m.from) }, m.from) : null,
    m.att ? attView(m) : null,
    m.text || m.bad ? h('div', { class: 'text' }, m.bad ? icon('triangle-alert', 'warn') : null, m.bad ? ' ' + m.text.replace(/^⚠\s*/, '') : m.text) : null,
    h('div', { class: 'meta' }, timeFmt.format(m.ts), status));
}

function updateBubble(m) {
  const el = document.getElementById('m-' + m.id);
  if (el) el.replaceWith(bubble(m));
}

function appendBubble(m) {
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.append(bubble(m));
  if (nearBottom || m.dir === 'out') box.scrollTop = box.scrollHeight;
}

async function touchContact(c, text, ts, incoming, from) {
  if (from && c.kind === 'group') text = `${from}: ${text}`;
  c.last = text.length > 80 ? text.slice(0, 80) + '…' : text;
  c.lastTs = ts;
  if (incoming && (state.active !== c.name || document.hidden)) c.unread = (c.unread || 0) + 1;
  await contacts.put(c);
  renderList();
}

// ---- отправка ----
function canSendHere() {
  const c = state.contacts.get(state.active);
  if (!c) return null;
  if (c.pending) { toast('Сначала проверьте новые ключи собеседника'); return null; }
  if (isGroup(c) && !c.member) { toast('Вы не состоите в группе'); return null; }
  return c;
}

const attLabel = (a) => (!a ? '' : a.kind === 'voice' ? 'Голосовое сообщение' : a.kind === 'image' ? (a.draw ? 'Рисунок' : 'Фото') : `Файл: ${a.name || ''}`);

async function sendText(text, att) {
  const c = canSendHere();
  if (!c) return;
  const m = { id: C.randomId(), peer: c.name, dir: 'out', from: state.me.name, text, ts: Date.now(), status: 'sending' };
  if (att) m.att = att;
  text = text || attLabel(att);
  await messages.put(m);
  const outbox = (await kv.get('outbox')) || [];
  outbox.push(m.id);
  await kv.set('outbox', outbox);
  appendBubble(m);
  touchContact(c, text, m.ts, false);
  transmit(m);
  askNotify();
}

async function transmit(m) {
  if (!state.net?.isOpen) return;
  const c = state.contacts.get(m.peer);
  try {
    if (isGroup(c)) await transmitGroup(c, m);
    else {
      const key = await C.chatKey(state.identity, state.me.name, c.name, c.ecdh);
      const box = await C.encryptMessage(key, { from: state.me.name, to: c.name, id: m.id }, bodyOf(m));
      await state.net.request({ t: 'send', id: m.id, to: c.name, ...box });
    }
    const cur = await messages.get(m.id);
    if (cur.status === 'sending') { cur.status = 'sent'; await messages.put(cur); updateBubble(cur); }
    const outbox = ((await kv.get('outbox')) || []).filter((x) => x !== m.id);
    await kv.set('outbox', outbox);
  } catch (e) {
    if (e.code) { // сервер отказал — не повторяем
      m.status = 'failed'; await messages.put(m); updateBubble(m);
      await kv.set('outbox', ((await kv.get('outbox')) || []).filter((x) => x !== m.id));
      toast(e.message);
    }
  }
}

function bodyOf(m, extra) {
  const b = { type: 'text', text: m.text, ts: m.ts, ...extra };
  if (m.att) b.att = m.att;
  return b;
}

async function flushOutbox() {
  for (const id of (await kv.get('outbox')) || []) {
    const m = await messages.get(id);
    if (m) await transmit(m);
  }
}

// ---- приём ----
async function onIncoming(p) {
  try {
    if (await messages.get(p.id)) return state.net.push({ t: 'ack', ids: [p.id] });
    if (p.g) return onGroupIncoming(p);
    let c;
    try { c = await ensureContact(p.from); } catch { return; }
    if (c.hidden) c.hidden = false;
    let text, ts = p.rts, bad = false, att;
    try {
      const key = await C.chatKey(state.identity, state.me.name, c.name, c.ecdh);
      const body = await C.decryptMessage(key, p);
      if (body.type === 'clear') { state.net.push({ t: 'ack', ids: [p.id] }); return clearChat(c.name, `${c.name} удалил(а) переписку`); }
      text = String(body.text ?? '');
      if (body.att && M.validAtt(body.att)) att = body.att;
      if (Number.isFinite(body.ts) && Math.abs(body.ts - p.rts) < 864e5) ts = body.ts;
    } catch {
      // возможно, у собеседника новые ключи — перепроверим
      const fresh = await ensureContact(p.from, { fresh: true }).catch(() => c);
      text = fresh.pending
        ? 'Сообщение зашифровано новым ключом собеседника. Проверьте код безопасности.'
        : 'Не удалось расшифровать сообщение';
      bad = true;
    }
    const m = { id: p.id, peer: c.name, dir: 'in', text, ts, bad };
    if (att) m.att = att;
    await messages.put(m);
    state.net.push({ t: 'ack', ids: [p.id] });
    if (state.active === c.name) appendBubble(m);
    await touchContact(c, text || attLabel(att), ts, true);
    notify(c.name, text || attLabel(att));
  } catch (e) { console.error(e); }
}

// ---------------- уведомления (браузер) ----------------
function askNotify() {
  if (isNative || !('Notification' in window) || Notification.permission !== 'default') return;
  Notification.requestPermission().catch(() => {});
}
function notify(from, text) {
  if (!document.hidden || isNative || !('Notification' in window) || Notification.permission !== 'granted') return;
  try { new Notification(from, { body: text.slice(0, 120), tag: from, icon: 'assets/icons/icon-192.png' }); } catch {}
}

// ---------------- обработчики ----------------
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const inp = $('input');
  const text = inp.value.trim();
  if (!text) return;
  inp.value = '';
  autoGrow();
  sendText(text);
});
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});
function autoGrow() {
  const i = $('input');
  i.style.height = 'auto';
  i.style.height = Math.min(i.scrollHeight, 160) + 'px';
}
$('input').addEventListener('input', autoGrow);

$('back-btn').addEventListener('click', () => {
  document.body.classList.remove('in-chat');
  state.active = null;
  renderList();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.active) {
    const c = state.contacts.get(state.active);
    if (c?.unread) { c.unread = 0; contacts.put(c); renderList(); }
  }
});

// новый чат
$('add-btn').addEventListener('click', () => {
  $('add-error').textContent = '';
  $('add-name').value = '';
  $('add-suggest').replaceChildren();
  $('dlg-add').showModal();
});
async function startChatWith(text) {
  const join = parseJoin(text);
  if (join) { await openByJoinLink(join); $('dlg-add').close(); return; }
  const inv = parseInvite(text);
  const c = inv ? await contactByInvite(inv.token, inv.fp, false) : null;
  const name = c ? c.name : text.trim().toLowerCase().replace(/^@/, '');
  if (name === state.me.name) throw new Error('Это вы :)');
  if (!c) await ensureContact(name);
  $('dlg-add').close();
  openChat(name);
}
$('add-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  try { await startChatWith($('add-name').value); } catch (ex) { $('add-error').textContent = ex.message; }
});

// подсказки при вводе логина
let suggestTimer, suggestSeq = 0;
$('add-name').addEventListener('input', () => {
  clearTimeout(suggestTimer);
  const q = $('add-name').value.trim().toLowerCase().replace(/^@/, '');
  $('add-error').textContent = '';
  if (q.length < 2 || parseInvite(q) || parseJoin(q)) { $('add-suggest').replaceChildren(); return; }
  suggestTimer = setTimeout(async () => {
    const seq = ++suggestSeq;
    try {
      const [{ users }, { groups }] = await Promise.all([
        state.net.request({ t: 'search', q: q.replace(/[^a-z0-9_]/g, '') }).catch(() => ({ users: [] })),
        state.net.request({ t: 'g.search', q }).catch(() => ({ groups: [] })),
      ]);
      if (seq !== suggestSeq) return;
      $('add-suggest').replaceChildren(...users.map((u) => {
        const av = h('span', { class: 'avatar sm' });
        renderAvatar(av, u.name, u.avatar);
        return h('button', { type: 'button', class: 'suggest-item', onclick: () => startChatWith(u.name).catch((ex) => { $('add-error').textContent = ex.message; }) }, av, h('span', {}, u.name));
      }), ...groups.map((g) => {
        const av = h('span', { class: 'avatar sm' });
        chatAvatar(av, { ...g, name: gkey(g.id) });
        return h('button', { type: 'button', class: 'suggest-item group', onclick: async () => { const c = await upsertGroup(g); $('dlg-add').close(); openChat(c.name); } },
          av, h('span', {}, g.title), h('small', { class: 'muted' }, g.kind === 'channel' ? plural(g.count, 'подписчик', 'подписчика', 'подписчиков') : plural(g.count, 'участник', 'участника', 'участников')));
      }));
    } catch { /* нет связи */ }
  }, 250);
});

// мой QR-код и ссылка
const MYQR_NOTE = 'Покажите код собеседнику или отправьте ссылку. По ним вас найдут, даже если вы скрыты из поиска. Если отсканировать код при встрече, ключи шифрования будут сразу проверены.';
let qrLink = '';
$('myqr-btn').addEventListener('click', () => {
  if (!state.me.invite) { toast('Нет соединения с сервером'); return; }
  showQR(myInviteLink(), 'Мой QR-код', MYQR_NOTE);
});
async function showQR(link, title, note) {
  qrLink = link;
  $('myqr-title').textContent = title;
  $('myqr-note').textContent = note;
  const { default: qrcode } = await import('../vendor/qrcode.mjs');
  const qr = qrcode(0, 'M');
  qr.addData(link);
  qr.make();
  $('myqr').innerHTML = qr.createSvgTag({ cellSize: 6, margin: 3, scalable: true });
  $('mylink').textContent = link;
  $('share-link-btn').hidden = !navigator.share;
  $('dlg-myqr').showModal();
}
$('copy-link-btn').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(qrLink); toast('Ссылка скопирована'); }
  catch { toast('Не удалось скопировать — выделите ссылку вручную'); }
});
$('share-link-btn').addEventListener('click', () => {
  const mine = qrLink === myInviteLink();
  navigator.share({ title: 'Матрёшка', text: mine ? `Напиши мне в Матрёшке: ${state.me.name}` : 'Присоединяйся в Матрёшке', url: qrLink }).catch(() => {});
});

// сканер QR (камера + jsQR)
let scanStream = null, scanRAF = 0;
function loadScript(src) {
  return new Promise((res, rej) => { const el = document.createElement('script'); el.src = src; el.onload = res; el.onerror = rej; document.head.append(el); });
}
$('scan-btn').addEventListener('click', async () => {
  $('scan-error').textContent = '';
  $('dlg-scan').showModal();
  try {
    if (!window.jsQR) await loadScript('vendor/jsQR.js');
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    const v = $('scan-video');
    v.srcObject = scanStream;
    await v.play();
    const cv = document.createElement('canvas');
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const tick = async () => {
      if (!scanStream) return;
      if (v.videoWidth) {
        const w = 480, hh = Math.round(480 * v.videoHeight / v.videoWidth);
        cv.width = w; cv.height = hh;
        ctx.drawImage(v, 0, 0, w, hh);
        const code = window.jsQR(ctx.getImageData(0, 0, w, hh).data, w, hh, { inversionAttempts: 'dontInvert' });
        const join = code && parseJoin(code.data);
        if (join) {
          stopScan(); $('dlg-scan').close(); $('dlg-add').close();
          openByJoinLink(join).catch((e) => toast(e.message));
          return;
        }
        const inv = code && parseInvite(code.data);
        if (inv) {
          stopScan(); $('dlg-scan').close();
          try { const c = await contactByInvite(inv.token, inv.fp, true); $('dlg-add').close(); openChat(c.name); if (c.verified) toast('Ключи проверены по QR-коду'); }
          catch (e) { toast(e.message); }
          return;
        }
      }
      scanRAF = requestAnimationFrame(tick);
    };
    tick();
  } catch (e) {
    $('scan-error').textContent = 'Нет доступа к камере. Разрешите его в настройках браузера или телефона.';
  }
});
function stopScan() {
  cancelAnimationFrame(scanRAF);
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
}
$('dlg-scan').addEventListener('close', stopScan);

// проверка ключей
let verifyingNew = false;
async function openVerify(useNew = false) {
  const c = state.contacts.get(state.active);
  verifyingNew = useNew && !!c.pending;
  const peerKeys = verifyingNew ? { name: c.name, ...c.pending } : c;
  const groups = await C.safetyNumber(state.me, { name: c.name, ecdh: peerKeys.ecdh, sign: peerKeys.sign });
  $('safety').replaceChildren(...groups.map((g) => h('span', {}, g)));
  $('verify-ok').textContent = verifyingNew ? 'Совпали — принять новые ключи' : (c.verified ? 'Снять отметку' : 'Цифры совпали');
  $('dlg-verify').showModal();
}
$('verify-btn').addEventListener('click', () => openVerify(!!state.contacts.get(state.active)?.pending));
$('dlg-verify').addEventListener('close', async () => {
  if ($('dlg-verify').returnValue !== 'ok') return;
  const c = state.contacts.get(state.active);
  if (verifyingNew && c.pending) {
    Object.assign(c, c.pending);
    delete c.pending;
    c.verified = true;
  } else c.verified = !c.verified;
  await contacts.put(c);
  renderPeerStatus(c);
  renderList();
});

// ---------------- вкладки ----------------
function setTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.tabbtn').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $('pane-chats').hidden = tab !== 'chats';
  $('pane-calls').hidden = tab !== 'calls';
  $('pane-settings').hidden = tab !== 'settings';
  if (tab === 'settings') renderSettings();
  if (tab === 'calls') renderCalls();
}
document.querySelectorAll('.tabbtn').forEach((b) => b.addEventListener('click', () => {
  setTab(b.dataset.tab);
  if (b.dataset.tab !== 'chats') document.body.classList.remove('in-chat');
}));

// настройки
function renderSettings() {
  const ag = $('avatar-grid');
  const own = h('span', { class: 'avatar' });
  renderAvatar(own, state.me.name, '');
  const refs = state.me.referrals || 0;
  const pickBtn = (o) => {
    const locked = o.need && refs < o.need && !state.me.admin;
    return h('button', {
      type: 'button', title: o.name || 'Буква ника',
      class: 'pick' + (o.id === (state.me.avatar || '') ? ' on' : '') + (locked ? ' locked' : ''),
      onclick: async () => {
        if (locked) { toast(`«${o.name}» откроется, когда вы пригласите ${o.need} друзей (сейчас ${refs}). Отправьте им свою ссылку: «+» → «Мой QR и ссылка».`); return; }
        try {
          await state.net.request({ t: 'profile', avatar: o.id });
          state.me.avatar = o.id; await kv.set('me', state.me); renderMe(); renderSettings();
        } catch (e) { toast(e.message); }
      },
    }, o.el, locked ? h('span', { class: 'pick-lock' }, icon('lock'), ` ${refs}/${o.need}`) : null);
  };
  const avEl = (a) => h('span', { class: 'avatar' }, h('img', { src: 'assets/' + a.file, alt: '' }));
  const cats = state.assets.avatarCategories || [{ id: '', name: '' }];
  const myPhoto = state.me.photo ? 'ph-' + state.me.photo : '';
  const photoEl = h('span', { class: 'avatar' });
  if (myPhoto) renderAvatar(photoEl, state.me.name, myPhoto);
  const sections = [h('div', { class: 'pick-grid' },
    pickBtn({ id: '', el: own }),
    myPhoto ? pickBtn({ id: myPhoto, name: 'Моё фото', el: photoEl }) : null,
    h('button', { type: 'button', class: 'pick upload-pick', id: 'avatar-upload', title: 'Загрузить своё фото', onclick: () => pickAvatar('me') },
      h('span', { class: 'avatar add' }, icon('camera'))),
    myPhoto ? h('button', { type: 'button', class: 'btn sm', onclick: () => delPhoto('me') }, 'Убрать фото') : null)];
  for (const cat of cats) {
    const list = state.assets.avatars.filter((a) => (a.cat || '') === cat.id || (!cat.id && !a.cat));
    if (!list.length) continue;
    sections.push(h('div', { class: 'pick-cat' }, cat.name),
      h('div', { class: 'pick-grid' }, list.map((a) => pickBtn({ id: a.id, name: a.name, need: a.need, el: avEl(a) }))));
  }
  ag.replaceChildren(...sections);

  $('bg-grid').replaceChildren(...state.assets.backgrounds.map((b) => {
    const sw = h('span', { class: 'swatch' });
    if (b.file) { sw.style.backgroundImage = `url("assets/${b.file}")`; sw.style.backgroundSize = b.tile ? 'auto' : 'cover'; }
    return h('button', { type: 'button', class: 'pick' + (b.id === state.settings.bg ? ' on' : ''), title: b.name,
      onclick: () => { state.settings.bg = b.id; saveSettings(); renderSettings(); } }, sw, h('small', {}, b.name));
  }));

  $('theme-row').replaceChildren(...state.assets.themes.map((t) => h('button', {
    type: 'button', class: 'btn' + (t.id === state.settings.theme ? ' primary' : ''),
    onclick: () => { state.settings.theme = t.id; saveSettings(); renderSettings(); },
  }, t.name)));

  $('server-url').textContent = state.server || '';
  renderPinSettings();
  $('priv-discoverable').checked = state.me.discoverable !== false;
  $('priv-lastseen').checked = state.me.showLastSeen !== false;
  $('admin-row').hidden = !state.me.admin;
}
$('profile-qr-btn').addEventListener('click', () => $('myqr-btn').click());

$('wipe-btn').addEventListener('click', async () => {
  if (!confirm('Выйти с этого устройства? История переписки здесь будет удалена. Войти снова можно по логину и паролю.')) return;
  await logout();
});

// service worker (офлайн-оболочка для PWA)
if ('serviceWorker' in navigator && !isNative && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot().catch((e) => { console.error(e); toast('Ошибка запуска: ' + e.message); });

// ---------------- конфиденциальность ----------------
async function setPrivacy(patch, el) {
  try {
    const { me } = await state.net.request({ t: 'profile', ...patch });
    updateMe(me);
    if (patch.resetInvite) toast('Старая ссылка и QR-код больше не работают');
  } catch (e) {
    toast(e.message);
    if (el) el.checked = !el.checked;
  }
}
$('priv-discoverable').addEventListener('change', (e) => setPrivacy({ discoverable: e.target.checked }, e.target));
$('priv-lastseen').addEventListener('change', (e) => setPrivacy({ showLastSeen: e.target.checked }, e.target));
$('reset-invite-btn').addEventListener('click', () => {
  if (confirm('Сбросить ссылку-приглашение? Старая ссылка и QR-код перестанут работать.')) setPrivacy({ resetInvite: true });
});

// ---------------- администрирование ----------------
const fullFmt = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
async function loadAdmin() {
  try {
    const r = await state.net.request({ t: 'admin.list', q: $('admin-q').value.trim().toLowerCase() });
    $('admin-stats').replaceChildren(
      ...[['Пользователей', r.stats.users], ['В сети', r.stats.online], ['Заблокировано', r.stats.banned], ['Ждут доставки', r.stats.queued]]
        .map(([k, v]) => h('div', {}, h('b', {}, String(v)), h('span', {}, k))));
    $('admin-list').replaceChildren(...r.users.map((u) => {
      const av = h('span', { class: 'avatar sm' });
      renderAvatar(av, u.name, u.avatar);
      const act = (patch, label, cls = '') => h('button', { type: 'button', class: 'btn sm ' + cls, onclick: async () => {
        if (patch.banned) {
          const reason = prompt(`Заблокировать ${u.name}? Причина (необязательно):`, '');
          if (reason === null) return;
          patch.reason = reason;
        }
        try { await state.net.request({ t: 'admin.set', name: u.name, ...patch }); loadAdmin(); } catch (e) { toast(e.message); }
      } }, label);
      const tags = [
        u.admin ? h('span', { class: 'tag' }, 'админ') : null,
        u.online ? h('span', { class: 'tag ok' }, 'в сети') : null,
        u.banned ? h('span', { class: 'tag bad' }, 'заблокирован') : null,
        u.muted ? h('span', { class: 'tag warn' }, 'не может писать') : null,
        !u.discoverable ? h('span', { class: 'tag' }, 'скрыт из поиска') : null,
      ];
      return h('div', { class: 'admin-user' + (u.banned ? ' banned' : '') },
        av,
        h('div', { class: 'au-body' },
          h('div', { class: 'au-name' }, u.name, ...tags),
          h('div', { class: 'muted small' },
            `рег. ${fullFmt.format(u.created)} · был ${u.lastSeen ? fullFmt.format(u.lastSeen) : '—'} · отправил ${u.sent}`
            + (u.banReason ? ` · причина: ${u.banReason}` : ''))),
        u.admin ? null : h('div', { class: 'au-actions' },
          u.muted ? act({ muted: false }, 'Разрешить писать') : act({ muted: true }, 'Запретить писать'),
          u.banned ? act({ banned: false }, 'Вернуть доступ', 'primary') : act({ banned: true }, 'Заблокировать', 'danger')));
    }), r.total > r.users.length ? h('p', { class: 'muted small' }, `Показаны ${r.users.length} из ${r.total}. Уточните поиск.`) : null);
  } catch (e) { toast(e.message); }
}
$('admin-btn').addEventListener('click', () => { $('dlg-admin').showModal(); loadAdmin(); });
let adminTimer;
$('admin-q').addEventListener('input', () => { clearTimeout(adminTimer); adminTimer = setTimeout(loadAdmin, 250); });

// ---------------- группы и каналы ----------------
function parseJoin(text) {
  const m = String(text).match(/[#&?]join=([A-Za-z0-9_-]{8,40})/);
  return m && { token: m[1] };
}
function groupLink(c) {
  const base = /^https?:/.test(state.server) ? new URL(state.server).origin + '/' : location.origin + '/';
  return `${base}#join=${c.invite}`;
}

// сохранить/обновить группу из ответа сервера
async function upsertGroup(g) {
  if (!g?.id) return null;
  const name = gkey(g.id);
  const prev = state.contacts.get(name);
  const c = { lastTs: g.created || Date.now(), last: '', unread: 0, ...(prev || {}), ...g, name };
  if (!g.members) delete c.members;
  if (!g.invite) delete c.invite;
  if (g.member) { delete c.left; delete c.kicked; }
  state.contacts.set(name, c);
  await contacts.put(c);
  renderList();
  if (state.active === name) renderHeader(c);
  if ($('dlg-ginfo').open && ginfoFor === name) renderGroupInfo();
  return c;
}

async function groupGone(id, kicked) {
  const c = state.contacts.get(gkey(id));
  if (!c) return;
  c.member = false; c.left = true; c.kicked = !!kicked; c.role = '';
  await contacts.put(c);
  toast(kicked ? `Вас удалили из «${c.title}»` : `«${c.title}» больше нет`);
  renderList();
  if (state.active === c.name) renderHeader(c);
  if ($('dlg-ginfo').open && ginfoFor === c.name) $('dlg-ginfo').close();
}

async function syncGroups() {
  try {
    const { groups } = await state.net.request({ t: 'g.mine' });
    const ids = new Set(groups.map((g) => g.id));
    for (const g of groups) await upsertGroup(g);
    for (const c of state.contacts.values()) {
      if (isGroup(c) && c.member && !ids.has(c.id)) { c.member = false; c.left = true; c.role = ''; await contacts.put(c); }
    }
    for (const c of state.contacts.values()) if (isGroup(c) && c.member && c.kind === 'channel' && c.open) loadPosts(c);
    renderList();
  } catch { /* старый сервер или нет связи */ }
}

async function openByJoinLink({ token }) {
  const { group } = await state.net.request({ t: 'g.get', invite: token });
  const c = await upsertGroup(group);
  c.joinToken = token;
  openChat(c.name);
}

$('join-btn').addEventListener('click', async () => {
  const c = state.contacts.get(state.active);
  if (!c) return;
  try {
    const { group } = await state.net.request({ t: 'g.join', id: c.id, invite: c.joinToken });
    await upsertGroup(group);
    toast(c.kind === 'channel' ? 'Вы подписались' : 'Вы вступили в группу');
  } catch (e) { toast(e.message); }
});

// Шифрованная рассылка: сообщение шифруется отдельно ключом пары с каждым участником.
async function transmitGroup(c, m) {
  if (c.kind === 'channel' && c.open) {
    await state.net.request({ t: 'g.post', id: c.id, mid: m.id, text: m.text, att: m.att ? JSON.stringify(m.att) : undefined });
    return;
  }
  const { users } = await state.net.request({ t: 'g.keys', id: c.id });
  const box = {};
  for (const u of users) {
    if (u.name === state.me.name) continue;
    let k = state.contacts.get(u.name);
    if (!k) {
      k = { name: u.name, ecdh: u.ecdh, sign: u.sign, avatar: u.avatar, verified: false, lastTs: Date.now(), last: '', unread: 0, hidden: true };
      state.contacts.set(u.name, k); await contacts.put(k);
    } else if (k.ecdh !== u.ecdh || k.sign !== u.sign) {
      if (!k.pending) { k.pending = { ecdh: u.ecdh, sign: u.sign }; await contacts.put(k); }
    }
    const key = await C.chatKey(state.identity, state.me.name, u.name, k.ecdh);
    box[u.name] = await C.encryptMessage(key, { from: state.me.name, to: u.name, id: m.id }, bodyOf(m, { g: c.id }));
  }
  await state.net.request({ t: 'g.send', id: c.id, mid: m.id, box });
}

async function onGroupIncoming(p) {
  let g = state.contacts.get(gkey(p.g));
  if (!g) {
    try { const { group } = await state.net.request({ t: 'g.get', id: p.g }); g = await upsertGroup(group); }
    catch { return state.net.push({ t: 'ack', ids: [p.id] }); }
  }
  let text, ts = p.rts, bad = false, att;
  try {
    const k = await ensureContact(p.from, { hidden: true });
    const key = await C.chatKey(state.identity, state.me.name, k.name, k.ecdh);
    const body = await C.decryptMessage(key, p);
    if (body.g !== p.g) throw new Error('чужая группа');
    text = String(body.text ?? '');
    if (body.att && M.validAtt(body.att)) att = body.att;
    if (Number.isFinite(body.ts) && Math.abs(body.ts - p.rts) < 864e5) ts = body.ts;
  } catch {
    text = 'Не удалось расшифровать сообщение'; bad = true;
  }
  const m = { id: p.id, peer: g.name, dir: 'in', from: p.from, text, ts, bad };
  if (att) m.att = att;
  await messages.put(m);
  state.net.push({ t: 'ack', ids: [p.id] });
  if (state.active === g.name) appendBubble(m);
  await touchContact(g, text || attLabel(att), ts, true, p.from);
  notify(g.title, `${p.from}: ${text || attLabel(att)}`);
}

// открытый канал: посты лежат на сервере
async function onPost(gid, post) {
  const c = state.contacts.get(gkey(gid));
  if (!c || !post?.id || (await messages.get(post.id))) return;
  const m = postMsg(c, post);
  await messages.put(m);
  if (state.active === c.name) appendBubble(m);
  await touchContact(c, m.text || attLabel(m.att), m.ts, m.dir === 'in');
  if (m.dir === 'in') notify(c.title, m.text || attLabel(m.att));
}
function postMsg(c, post) {
  const m = { id: post.id, peer: c.name, dir: post.from === state.me.name ? 'out' : 'in', from: post.from, text: String(post.text || ''), ts: post.ts, status: 'sent' };
  try { const a = post.att && JSON.parse(post.att); if (M.validAtt(a)) m.att = a; } catch { /* битое вложение */ }
  return m;
}
async function loadPosts(c) {
  try {
    const after = c.member ? (c.postsTs || 0) : 0;
    const { posts } = await state.net.request({ t: 'g.history', id: c.id, after });
    let changed = false;
    for (const post of posts) {
      if (await messages.get(post.id)) continue;
      const pm = postMsg(c, post);
      await messages.put(pm);
      c.postsTs = Math.max(c.postsTs || 0, post.ts);
      if (c.member) { c.last = (pm.text || attLabel(pm.att)).slice(0, 80); c.lastTs = post.ts; if (state.active !== c.name) c.unread = (c.unread || 0) + 1; }
      changed = true;
    }
    if (!changed) return;
    await contacts.put(c);
    renderList();
    if (state.active === c.name) openChat(c.name);
  } catch { /* нет связи */ }
}

function openDM(name) {
  if (name === state.me.name) return;
  ensureContact(name).then((c) => { c.hidden = false; contacts.put(c); $('dlg-ginfo').close(); openChat(name); }).catch((e) => toast(e.message));
}

// создание
let gnewKind = 'group';
function openGroupNew(kind) {
  gnewKind = kind;
  const ch = kind === 'channel';
  $('gnew-title').textContent = ch ? 'Новый канал' : 'Новая группа';
  $('gnew-name').placeholder = ch ? 'например, Новости района' : 'например, Друзья';
  $('gnew-closed-hint').textContent = ch
    ? 'Подписаться можно только по ссылке-приглашению. Посты защищены сквозным шифрованием.'
    : 'Вступить можно только по ссылке-приглашению или если вас добавят. Сообщения защищены сквозным шифрованием.';
  $('gnew-open-hint').textContent = ch
    ? 'Канал можно найти в поиске, подписаться может любой. Посты публичные: хранятся на сервере, их видят все, в том числе новые подписчики.'
    : 'Группу можно найти в поиске по названию, вступить может любой. Сообщения всё равно шифруются для каждого участника.';
  $('gnew-name').value = ''; $('gnew-about').value = ''; $('gnew-error').textContent = '';
  document.querySelector('input[name="gnew-open"][value="closed"]').checked = true;
  $('dlg-add').close();
  $('dlg-gnew').showModal();
}
$('new-group-btn').addEventListener('click', () => openGroupNew('group'));
$('new-channel-btn').addEventListener('click', () => openGroupNew('channel'));
$('gnew-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  try {
    const open = document.querySelector('input[name="gnew-open"]:checked').value === 'open';
    const { group } = await state.net.request({ t: 'g.create', kind: gnewKind, title: $('gnew-name').value, about: $('gnew-about').value, open });
    const c = await upsertGroup(group);
    $('dlg-gnew').close();
    openChat(c.name);
  } catch (ex) { $('gnew-error').textContent = ex.message; }
});

// информация о группе
let ginfoFor = '';
$('info-btn').addEventListener('click', async () => {
  const c = state.contacts.get(state.active);
  if (!c) return;
  ginfoFor = c.name;
  renderGroupInfo();
  $('dlg-ginfo').showModal();
  try { const { group } = await state.net.request({ t: 'g.get', id: c.id, invite: c.joinToken }); await upsertGroup(group); } catch { /* офлайн */ }
});
function renderGroupInfo() {
  const c = state.contacts.get(ginfoFor);
  if (!c) return;
  const admin = c.role === 'owner' || c.role === 'admin';
  const ch = c.kind === 'channel';
  chatAvatar($('ginfo-avatar'), c);
  $('ginfo-title').textContent = c.title;
  $('ginfo-kind').textContent = `${ch ? (c.open ? 'Открытый канал' : 'Закрытый канал') : (c.open ? 'Открытая группа' : 'Закрытая группа')} · ${ch ? plural(c.count || 0, 'подписчик', 'подписчика', 'подписчиков') : plural(c.count || 0, 'участник', 'участника', 'участников')}`
    + (ch && c.open ? ' · посты публичные' : ' · сквозное шифрование');
  $('ginfo-about').textContent = c.about || '';
  $('ginfo-about').hidden = !c.about;
  $('ginfo-invite').hidden = !c.invite;
  if (c.invite) $('ginfo-link').textContent = groupLink(c);
  $('ginfo-reset').hidden = !admin;
  $('ginfo-add-row').hidden = !(c.member && (admin || (!ch && c.open)));
  $('ginfo-rename').hidden = !admin;
  $('ginfo-photo').hidden = !admin;
  $('ginfo-delete').hidden = c.role !== 'owner';
  $('ginfo-leave').hidden = !c.member;
  $('ginfo-members-title').lastChild.textContent = ch ? ' Подписчики' : ' Участники';
  const list = c.members || [];
  $('ginfo-members').replaceChildren(...(list.length ? list : []).map((n) => {
    const av = h('span', { class: 'avatar sm' });
    const k = state.contacts.get(n);
    renderAvatar(av, n, k?.avatar || '');
    const isOwner = n === c.owner, isAdm = c.admins?.includes(n);
    const act = (label, fn, cls = '') => h('button', { type: 'button', class: 'btn sm ' + cls, onclick: fn }, label);
    const acts = [];
    if (n !== state.me.name && admin && !isOwner && (c.role === 'owner' || !isAdm))
      acts.push(act('Удалить', () => gAction({ t: 'g.kick', name: n }, `Удалить ${n}?`), 'danger'));
    if (c.role === 'owner' && n !== state.me.name)
      acts.push(act(isAdm ? 'Снять админа' : 'Сделать админом', () => gAction({ t: 'g.admin', name: n, on: !isAdm })));
    return h('div', { class: 'gm' },
      h('button', { type: 'button', class: 'gm-who', onclick: () => openDM(n) }, av, h('span', {}, n === state.me.name ? `${n} (вы)` : n),
        isOwner ? h('span', { class: 'tag', title: 'Создатель' }, icon('crown'), ' создатель') : isAdm ? h('span', { class: 'tag' }, 'админ') : null),
      h('div', { class: 'gm-actions' }, acts));
  }), list.length ? null : h('p', { class: 'muted small' }, ch ? 'Список подписчиков видят только админы канала.' : 'Список участников появится после вступления.'));
}
async function gAction(req, ask) {
  const c = state.contacts.get(ginfoFor);
  if (ask && !confirm(ask)) return;
  try { const r = await state.net.request({ ...req, id: c.id }); if (r.group) await upsertGroup(r.group); return r; }
  catch (e) { toast(e.message); }
}
$('ginfo-copy').addEventListener('click', async () => {
  const c = state.contacts.get(ginfoFor);
  try { await navigator.clipboard.writeText(groupLink(c)); toast('Ссылка скопирована'); } catch { toast('Не удалось скопировать'); }
});
$('ginfo-qr').addEventListener('click', () => {
  const c = state.contacts.get(ginfoFor);
  showQR(groupLink(c), c.title, c.kind === 'channel' ? 'Отсканируйте код, чтобы подписаться на канал.' : 'Отсканируйте код, чтобы вступить в группу.');
});
$('ginfo-reset').addEventListener('click', () => gAction({ t: 'g.edit', resetInvite: true }, 'Сбросить ссылку? Старая перестанет работать.').then((r) => r && toast('Ссылка обновлена')));
$('ginfo-add-btn').addEventListener('click', async () => {
  const name = $('ginfo-add').value.trim().toLowerCase().replace(/^@/, '');
  if (!name) return;
  const r = await gAction({ t: 'g.add', name });
  if (r) { $('ginfo-add').value = ''; toast(`${name} добавлен(а)`); }
});
$('ginfo-rename').addEventListener('click', () => {
  const c = state.contacts.get(ginfoFor);
  const t = prompt('Новое название', c.title);
  if (t && t.trim()) gAction({ t: 'g.edit', title: t });
});
$('ginfo-leave').addEventListener('click', async () => {
  const c = state.contacts.get(ginfoFor);
  if (!confirm(c.kind === 'channel' ? `Отписаться от «${c.title}»?` : `Выйти из «${c.title}»?`)) return;
  try {
    await state.net.request({ t: 'g.leave', id: c.id });
    c.member = false; c.role = ''; c.left = true;
    await contacts.put(c);
    $('dlg-ginfo').close();
    renderList(); renderHeader(c);
  } catch (e) { toast(e.message); }
});
$('ginfo-delete').addEventListener('click', async () => {
  const c = state.contacts.get(ginfoFor);
  if (!confirm(`Удалить «${c.title}» для всех? Это нельзя отменить.`)) return;
  const r = await gAction({ t: 'g.delete' });
  if (r) { $('dlg-ginfo').close(); groupGone(c.id, false); }
});

// ---------------- звонки ----------------
initCalls({ state, ensureContact, toast, renderAvatar, notify, onLog: () => { if (state.tab === 'calls') renderCalls(); renderMissed(); } });
$('call-audio-btn').addEventListener('click', () => state.active && startCall(state.active, false));
$('call-video-btn').addEventListener('click', () => state.active && startCall(state.active, true));

async function renderMissed() {
  const n = (await kv.get('missedCalls')) || 0;
  $('tab-missed').hidden = !n;
  $('tab-missed').textContent = String(n);
}
renderMissed();

async function renderCalls() {
  await kv.set('missedCalls', 0);
  renderMissed();
  const list = (await kv.get('calls')) || [];
  $('calls-empty').hidden = list.length > 0;
  const label = { ok: '', missed: 'пропущенный', declined: 'отклонён', busy: 'занято', noanswer: 'нет ответа', failed: 'не удался', ended: 'отменён' };
  $('call-list').replaceChildren(...list.map((x) => {
    const av = h('span', { class: 'avatar' });
    renderAvatar(av, x.peer, state.contacts.get(x.peer)?.avatar || '');
    const missed = x.dir === 'in' && x.status !== 'ok';
    const dur = x.dur ? `${Math.floor(x.dur / 60)}:${String(x.dur % 60).padStart(2, '0')}` : label[x.status] || '';
    return h('div', { class: 'chat-item call-item' + (missed ? ' missed' : '') },
      h('button', { type: 'button', class: 'ci-open', onclick: () => openDM(x.peer) }, av,
        h('span', { class: 'ci-body' },
          h('span', { class: 'ci-top' }, h('span', { class: 'ci-name' }, x.peer), h('span', { class: 'ci-time' }, shortTime(x.ts))),
          h('span', { class: 'ci-bottom' }, h('span', { class: 'ci-last' },
            icon(missed ? 'phone-missed' : x.dir === 'in' ? 'phone-incoming' : 'phone-outgoing'),
            ` ${x.video ? 'Видео' : 'Аудио'}${dur ? ' · ' + dur : ''}`)))),
      h('button', { type: 'button', class: 'icon-btn', title: 'Позвонить', onclick: async () => { try { await ensureContact(x.peer); startCall(x.peer, !!x.video); } catch (e) { toast(e.message); } } }, icon(x.video ? 'video' : 'phone')));
  }));
}

// ---------------- вложения ----------------
const urlCache = new Map();
async function attUrl(att) {
  if (urlCache.has(att.blob)) return urlCache.get(att.blob);
  const blob = await M.download(state.net, att);
  const url = URL.createObjectURL(blob);
  urlCache.set(att.blob, url);
  return url;
}

function attView(m) {
  const a = m.att;
  if (a.kind === 'image') {
    const img = h('img', { alt: a.draw ? 'Рисунок' : 'Фото', src: a.thumb || '', class: 'blur' });
    const box = h('button', { type: 'button', class: 'att-img' + (a.draw ? ' draw' : ''), style: a.w && a.h ? `aspect-ratio: ${a.w} / ${a.h}` : '',
      onclick: async () => { try { openViewer(await attUrl(a), a.name || 'photo.jpg'); } catch (e) { toast(e.message); } } }, img);
    if (a.size <= 10e6) attUrl(a).then((u) => { img.src = u; img.classList.remove('blur'); }).catch(() => box.classList.add('gone'));
    return box;
  }
  if (a.kind === 'voice') return voiceView(a);
  const btn = h('button', { type: 'button', class: 'att-file', onclick: async () => {
    btn.classList.add('loading');
    try {
      const url = await attUrl(a);
      const link = h('a', { href: url, download: (a.name || 'file').replace(/[\\/:*?"<>|]/g, '_') });
      document.body.append(link); link.click(); link.remove();
    } catch (e) { toast(e.message); }
    btn.classList.remove('loading');
  } }, h('span', { class: 'att-icon' }, icon('file-text')), h('span', { class: 'att-meta' }, h('b', {}, a.name || 'Файл'), h('small', {}, M.fmtSize(a.size))), icon('download', 'dl'));
  return btn;
}

let playing = null;
function voiceView(a) {
  const btn = h('button', { type: 'button', class: 'vplay', 'aria-label': 'Слушать' }, icon('play'));
  const bar = h('span', { class: 'vbar' }, h('i'));
  const time = h('span', { class: 'vtime' }, M.fmtDur(a.dur || 0));
  const box = h('div', { class: 'att-voice' }, btn, bar, time);
  let audio = null;
  const setIcon = (n) => btn.replaceChildren(icon(n));
  btn.addEventListener('click', async () => {
    try {
      if (!audio) {
        btn.classList.add('loading');
        audio = new Audio(await attUrl(a));
        btn.classList.remove('loading');
        audio.ontimeupdate = () => {
          const d = audio.duration && isFinite(audio.duration) ? audio.duration : a.dur || 1;
          bar.firstChild.style.width = `${Math.min(100, (audio.currentTime / d) * 100)}%`;
          time.textContent = M.fmtDur(audio.currentTime);
        };
        audio.onended = () => { setIcon('play'); bar.firstChild.style.width = '0'; time.textContent = M.fmtDur(a.dur || 0); playing = null; };
        audio.onpause = () => setIcon('play');
        audio.onplay = () => setIcon('pause');
      }
      if (audio.paused) { if (playing && playing !== audio) playing.pause(); playing = audio; await audio.play(); }
      else audio.pause();
    } catch (e) { btn.classList.remove('loading'); toast(e.message || 'Не удалось воспроизвести'); }
  });
  bar.addEventListener('click', (e) => {
    if (!audio?.duration || !isFinite(audio.duration)) return;
    const r = bar.getBoundingClientRect();
    audio.currentTime = ((e.clientX - r.left) / r.width) * audio.duration;
  });
  return box;
}

function openViewer(url, name) {
  $('viewer-img').src = url;
  $('viewer-save').href = url;
  $('viewer-save').download = name;
  $('dlg-viewer').showModal();
}

// загрузка и отправка одного вложения
async function sendAtt(blob, meta, caption = '') {
  const c = canSendHere();
  if (!c) return;
  if (!state.net?.isOpen) return toast('Нет соединения с сервером');
  if (blob.size > M.MAX_FILE) return toast('Файл больше 25 МБ');
  const bar = $('upload-bar');
  bar.hidden = false;
  $('upload-text').textContent = `Отправка: ${meta.kind === 'voice' ? 'голосовое' : meta.name || attLabel(meta)}`;
  $('upload-progress').style.width = '0';
  try {
    const up = await M.upload(state.net, blob, (f) => { $('upload-progress').style.width = `${Math.round(f * 100)}%`; });
    await sendText(caption, { ...meta, ...up, mime: blob.type || 'application/octet-stream' });
  } catch (e) { toast('Не отправлено: ' + e.message); }
  finally { bar.hidden = true; }
}

$('attach-btn').addEventListener('click', () => { if (canSendHere()) $('dlg-attach').showModal(); });
$('att-photo').addEventListener('click', () => { $('dlg-attach').close(); $('pick-photo').click(); });
$('att-file').addEventListener('click', () => { $('dlg-attach').close(); $('pick-file').click(); });
$('att-draw').addEventListener('click', () => { $('dlg-attach').close(); openDraw(); });
$('pick-photo').addEventListener('change', async (e) => {
  const list = [...e.target.files];
  e.target.value = '';
  for (const f of list) {
    try {
      const img = await M.prepareImage(f);
      await sendAtt(img.blob, { kind: 'image', name: f.name.replace(/\.[^.]+$/, '') + '.jpg', w: img.w, h: img.h, thumb: img.thumb });
    } catch (ex) { toast(ex.message); }
  }
});
$('pick-file').addEventListener('change', async (e) => {
  const list = [...e.target.files];
  e.target.value = '';
  for (const f of list) await sendAtt(f, { kind: 'file', name: f.name.slice(0, 120) });
});

// ---------------- голосовые ----------------
let rec = null, recTimer = 0;
function updateComposerButtons() {
  const has = $('input').value.trim().length > 0;
  $('send-btn').hidden = !has;
  $('mic-btn').hidden = has;
}
$('input').addEventListener('input', updateComposerButtons);
$('composer').addEventListener('submit', () => setTimeout(updateComposerButtons));
$('mic-btn').addEventListener('click', async () => {
  if (!canSendHere()) return;
  if (!window.MediaRecorder) return toast('Запись голоса не поддерживается на этом устройстве');
  try {
    rec = new M.VoiceRecorder();
    await rec.start();
  } catch (e) {
    rec = null;
    return toast(e.name === 'NotAllowedError' ? 'Нет доступа к микрофону. Разрешите его в настройках.' : 'Не удалось включить микрофон');
  }
  $('composer').hidden = true;
  $('rec-bar').hidden = false;
  const tick = () => {
    $('rec-time').textContent = M.fmtDur(rec.seconds);
    if (rec.seconds >= 300) return $('rec-send').click(); // не длиннее 5 минут
    recTimer = setTimeout(tick, 250);
  };
  tick();
});
function endRec() {
  clearTimeout(recTimer);
  $('rec-bar').hidden = true;
  $('composer').hidden = false;
}
$('rec-cancel').addEventListener('click', () => { rec?.cancel(); rec = null; endRec(); });
$('rec-send').addEventListener('click', async () => {
  if (!rec) return;
  const r = rec; rec = null;
  endRec();
  const { blob, dur } = await r.stop();
  if (dur < 0.7 || !blob.size) return toast('Слишком короткое голосовое');
  await sendAtt(blob, { kind: 'voice', dur: Math.round(dur * 10) / 10 });
});

// ---------------- рисунок ----------------
const COLORS = ['#1b1230', '#ffffff', '#e2456b', '#ef8a4c', '#ffd166', '#30a46c', '#3e8ed0', '#8e4ec6'];
const draw = { strokes: [], cur: null, color: COLORS[0], eraser: false };
function openDraw() {
  if (!canSendHere()) return;
  draw.strokes = []; draw.cur = null; draw.eraser = false; draw.color = COLORS[0];
  $('draw-colors').replaceChildren(...COLORS.map((c) => h('button', {
    type: 'button', class: 'swatch-dot' + (c === draw.color ? ' on' : ''), style: `background:${c}`, 'aria-label': 'Цвет',
    onclick: (e) => { draw.color = c; draw.eraser = false; $('draw-eraser').classList.remove('on'); document.querySelectorAll('.swatch-dot').forEach((d) => d.classList.toggle('on', d === e.currentTarget)); },
  })));
  redraw();
  $('dlg-draw').showModal();
}
function redraw() {
  const cv = $('draw-canvas'), ctx = cv.getContext('2d');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.lineCap = ctx.lineJoin = 'round';
  for (const s of draw.strokes) {
    ctx.strokeStyle = s.color; ctx.lineWidth = s.size; ctx.beginPath();
    s.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    if (s.pts.length === 1) ctx.lineTo(s.pts[0][0] + 0.1, s.pts[0][1]);
    ctx.stroke();
  }
}
{
  const cv = $('draw-canvas');
  const pos = (e) => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) * (cv.width / r.width), (e.clientY - r.top) * (cv.height / r.height)]; };
  cv.addEventListener('pointerdown', (e) => {
    cv.setPointerCapture(e.pointerId);
    const scale = cv.width / cv.getBoundingClientRect().width;
    draw.cur = { color: draw.eraser ? '#ffffff' : draw.color, size: Number($('draw-size').value) * scale * (draw.eraser ? 2.5 : 1), pts: [pos(e)] };
    draw.strokes.push(draw.cur); redraw();
  });
  cv.addEventListener('pointermove', (e) => { if (!draw.cur) return; draw.cur.pts.push(pos(e)); redraw(); });
  const end = () => { draw.cur = null; };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
}
$('draw-eraser').addEventListener('click', () => { draw.eraser = !draw.eraser; $('draw-eraser').classList.toggle('on', draw.eraser); });
$('draw-undo').addEventListener('click', () => { draw.strokes.pop(); redraw(); });
$('draw-clear').addEventListener('click', () => { draw.strokes = []; redraw(); });
$('dlg-draw').addEventListener('close', async () => {
  if ($('dlg-draw').returnValue !== 'ok') return;
  if (!draw.strokes.length) return toast('Рисунок пустой');
  const cv = $('draw-canvas');
  const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
  await sendAtt(blob, { kind: 'image', draw: true, name: 'drawing.png', w: cv.width, h: cv.height, thumb: M.thumbOf(cv) });
});

// ---------------- удаление чатов ----------------
let deleteFor = '';
function askDelete(name) {
  const c = state.contacts.get(name);
  if (!c) return;
  deleteFor = name;
  const g = isGroup(c);
  $('delete-text').textContent = g
    ? (c.member ? `Вы выйдете из «${c.title}», а переписка удалится с этого устройства.` : `Переписка «${c.title}» удалится с этого устройства.`)
    : `Переписка с ${c.name} удалится с этого устройства.`;
  $('delete-both-row').hidden = g;
  $('delete-both').checked = false;
  $('delete-both-label').textContent = `Удалить и у ${c.name}`;
  $('dlg-delete').showModal();
}
$('dlg-delete').addEventListener('close', async () => {
  if ($('dlg-delete').returnValue !== 'ok') return;
  const c = state.contacts.get(deleteFor);
  if (!c) return;
  try {
    if (isGroup(c) && c.member) await state.net.request({ t: 'g.leave', id: c.id });
    if (!isGroup(c) && $('delete-both').checked) {
      const id = C.randomId();
      const key = await C.chatKey(state.identity, state.me.name, c.name, c.ecdh);
      const box = await C.encryptMessage(key, { from: state.me.name, to: c.name, id }, { type: 'clear', ts: Date.now() });
      await state.net.request({ t: 'send', id, to: c.name, ...box });
    }
  } catch (e) { return toast(e.message); }
  await clearChat(c.name);
  toast('Чат удалён');
});
// удалить переписку на этом устройстве (ключи собеседника остаются — для проверки подмены)
async function clearChat(name, note) {
  const c = state.contacts.get(name);
  if (!c) return;
  const msgs = await messages.forPeer(name);
  const blobs = msgs.filter((m) => m.att).map((m) => m.att.blob);
  await messages.delPeer(name);
  if (blobs.length) files.del(blobs).catch(() => {});
  if (isGroup(c)) { state.contacts.delete(name); await contacts.del(name); }
  else { c.hidden = true; c.last = ''; c.unread = 0; await contacts.put(c); }
  if (state.active === name) {
    state.active = null;
    document.body.classList.remove('in-chat');
    $('chat-view').hidden = true;
    $('chat-placeholder').hidden = false;
  }
  renderList();
  if (note) toast(note);
}
$('menu-btn').addEventListener('click', () => {
  const c = state.contacts.get(state.active);
  if (!c) return;
  $('menu-title').textContent = titleOf(c);
  $('menu-verify').hidden = isGroup(c);
  $('dlg-menu').showModal();
});
$('menu-verify').addEventListener('click', () => { $('dlg-menu').close(); $('verify-btn').click(); });
$('menu-delete').addEventListener('click', () => { $('dlg-menu').close(); askDelete(state.active); });
$('ginfo-delchat').addEventListener('click', () => { $('dlg-ginfo').close(); askDelete(ginfoFor); });
// долгое нажатие или правая кнопка на чате в списке
{
  let t = 0;
  const target = (e) => e.target.closest('.chat-item:not(.call-item)');
  $('chat-list').addEventListener('contextmenu', (e) => { const el = target(e); if (!el) return; e.preventDefault(); if (el.dataset.name) askDelete(el.dataset.name); });
  $('chat-list').addEventListener('pointerdown', (e) => {
    const el = target(e); if (!el || e.pointerType === 'mouse') return;
    t = setTimeout(() => { const n = el.dataset.name; if (n) { suppress = true; navigator.vibrate?.(30); askDelete(n); } }, 600);
  });
  let suppress = false;
  $('chat-list').addEventListener('click', (e) => { if (suppress) { suppress = false; e.stopPropagation(); e.preventDefault(); } }, true);
  for (const ev of ['pointerup', 'pointercancel', 'pointermove']) $('chat-list').addEventListener(ev, () => clearTimeout(t));
}

// ---------------- свои аватарки ----------------
let avatarTarget = 'me';
function pickAvatar(target) { avatarTarget = target; $('pick-avatar').click(); }
$('pick-avatar').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = await M.avatarFrom(f);
    const r = await state.net.request({ t: 'photo.set', target: avatarTarget, data });
    if (r.me) { updateMe(r.me); renderMe(); if (state.tab === 'settings') renderSettings(); toast('Фото обновлено'); }
    if (r.group) { await upsertGroup(r.group); toast('Фото группы обновлено'); }
  } catch (ex) { toast(ex.message); }
});
async function delPhoto(target) {
  try {
    const r = await state.net.request({ t: 'photo.del', target });
    if (r.me) { updateMe(r.me); renderMe(); renderSettings(); }
    if (r.group) await upsertGroup(r.group);
  } catch (e) { toast(e.message); }
}
$('ginfo-photo').addEventListener('click', () => { const c = state.contacts.get(ginfoFor); if (c) pickAvatar(c.id); });
