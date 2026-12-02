import * as C from './crypto.js';
import { kv, contacts, messages, wipeAll } from './store.js';
import { Net } from './net.js';

const $ = (id) => document.getElementById(id);
const isNative = !!window.Capacitor?.isNativePlatform?.();

const state = {
  me: null,          // { name, ecdh, sign, avatar }
  identity: null,    // CryptoKey-пары
  net: null,
  assets: { avatars: [], backgrounds: [], themes: [] },
  contacts: new Map(),
  active: null,      // имя открытого собеседника
  settings: { theme: 'sunset', bg: 'sunset' },
};

// ---------------- утилиты интерфейса ----------------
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

function renderAvatar(el, name, avatarId) {
  el.replaceChildren();
  el.style.background = '';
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

function defaultServer() {
  if (!isNative && /^https?:$/.test(location.protocol)) return location.origin;
  return '';
}

// ---------------- старт ----------------
async function boot() {
  try {
    state.assets = await (await fetch('assets/assets.json', { cache: 'no-cache' })).json();
  } catch { /* без ассетов работаем на встроенных аватарках */ }
  state.settings = { ...state.settings, ...((await kv.get('settings')) || {}) };
  applyLook();

  const identity = await kv.get('identity');
  if (!identity) return showSetup();

  state.identity = identity;
  state.me = await kv.get('me');
  for (const c of await contacts.all()) state.contacts.set(c.name, c);
  showMain();
  connect(await kv.get('server'), false);
}

function showSetup() {
  $('setup').hidden = false;
  $('main').hidden = true;
  const def = defaultServer();
  $('setup-server').value = def;
  $('setup-server-row').hidden = !!def;
  $('setup-name').focus();
}

$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('setup-error');
  err.textContent = '';
  const name = $('setup-name').value.trim().toLowerCase();
  let server = $('setup-server').value.trim() || defaultServer();
  if (!server) { err.textContent = 'Укажите адрес сервера'; $('setup-server-row').hidden = false; return; }
  if (!/^https?:\/\//.test(server)) server = 'https://' + server;
  try { new URL(server); } catch { err.textContent = 'Некорректный адрес сервера'; return; }

  const btn = e.submitter || $('setup-form').querySelector('button');
  btn.disabled = true;
  btn.textContent = 'Создаю ключи…';
  let net;
  try {
    const id = await C.generateIdentity();
    net = new Net(wsUrl(server));
    const nonce = await new Promise((resolve, reject) => {
      net.on('challenge', (m) => resolve(m.nonce));
      net.on('close', () => reject(new Error('Не удалось подключиться к серверу')));
      net.connect();
    });
    await net.request({ t: 'register', name, ecdh: id.ecdhPub, sign: id.signPub, sig: await C.signNonce(id, nonce) });
    net.close();
    state.identity = { ecdh: id.ecdh, sign: id.sign };
    state.me = { name, ecdh: id.ecdhPub, sign: id.signPub, avatar: '' };
    await kv.set('identity', state.identity);
    await kv.set('me', state.me);
    await kv.set('server', server);
    $('setup').hidden = true;
    showMain();
    connect(server, true);
  } catch (ex) {
    net?.close();
    err.textContent = ex.message || String(ex);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Создать аккаунт';
  }
});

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
    } catch (e) { toast('Вход не удался: ' + e.message); }
  });
  net.on('ready', (m) => {
    setConn('on');
    if (m.me?.avatar !== undefined && m.me.avatar !== state.me.avatar) {
      state.me.avatar = m.me.avatar; kv.set('me', state.me); renderMe();
    }
    flushOutbox();
  });
  net.on('close', () => setConn('off'));
  net.on('msg', onIncoming);
  net.on('delivered', async (m) => {
    const msg = await messages.get(m.id);
    if (msg && msg.dir === 'out') { msg.status = 'delivered'; await messages.put(msg); updateBubble(msg); }
  });
  net.connect();
}

// ---------------- контакты ----------------
async function fetchUser(name) {
  const { user } = await state.net.request({ t: 'lookup', name });
  return user;
}

// Получаем ключи собеседника. Первый раз доверяем (TOFU) и запоминаем.
// Если сервер потом отдаст ДРУГИЕ ключи — показываем предупреждение.
async function ensureContact(name, { fresh = false } = {}) {
  let c = state.contacts.get(name);
  if (c && !fresh) return c;
  const u = await fetchUser(name);
  if (!c) {
    c = { name, ecdh: u.ecdh, sign: u.sign, avatar: u.avatar, verified: false, lastTs: Date.now(), last: '', unread: 0 };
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

function renderList() {
  const list = $('chat-list');
  const items = [...state.contacts.values()].sort((a, b) => b.lastTs - a.lastTs);
  $('chat-empty').hidden = items.length > 0;
  list.replaceChildren(...items.map((c) => {
    const av = h('span', { class: 'avatar' });
    renderAvatar(av, c.name, c.avatar);
    return h('button', { class: 'chat-item' + (c.name === state.active ? ' active' : ''), onclick: () => openChat(c.name) },
      av,
      h('span', { class: 'ci-body' },
        h('span', { class: 'ci-top' },
          h('span', { class: 'ci-name' }, c.name, c.verified ? h('span', { class: 'badge-ok', title: 'Ключи проверены' }, '✓') : null),
          h('span', { class: 'ci-time' }, c.last ? shortTime(c.lastTs) : '')),
        h('span', { class: 'ci-bottom' },
          h('span', { class: 'ci-last' }, c.last || 'Нет сообщений'),
          c.unread ? h('span', { class: 'ci-unread' }, String(c.unread)) : null)));
  }));
  const total = items.reduce((s, c) => s + (c.unread || 0), 0);
  document.title = total ? `(${total}) Матрёшка` : 'Матрёшка';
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
  contacts.put(c);
  document.body.classList.add('in-chat');
  $('chat-placeholder').hidden = true;
  $('chat-view').hidden = false;
  renderAvatar($('peer-avatar'), c.name, c.avatar);
  $('peer-name').textContent = c.name;
  renderPeerStatus(c);
  renderList();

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
  if (state.net?.isOpen) ensureContact(name, { fresh: true }).then((cc) => {
    if (state.active === name) { renderAvatar($('peer-avatar'), cc.name, cc.avatar); renderPeerStatus(cc); }
    renderList();
  }).catch(() => {});
}

function renderPeerStatus(c) {
  $('peer-status').textContent = c.verified ? '🔒 Ключи проверены' : '🔒 Ключи не проверены';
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
  const status = m.dir === 'out' ? h('span', { class: 'st', 'data-s': m.status }, { sending: '◷', sent: '✓', delivered: '✓✓', failed: '!' }[m.status] || '') : null;
  return h('div', { class: `msg ${m.dir}` + (m.bad ? ' bad' : ''), id: 'm-' + m.id },
    h('div', { class: 'text' }, m.text),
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

async function touchContact(c, text, ts, incoming) {
  c.last = text.length > 80 ? text.slice(0, 80) + '…' : text;
  c.lastTs = ts;
  if (incoming && (state.active !== c.name || document.hidden)) c.unread = (c.unread || 0) + 1;
  await contacts.put(c);
  renderList();
}

// ---- отправка ----
async function sendText(text) {
  const c = state.contacts.get(state.active);
  if (!c) return;
  if (c.pending) { toast('Сначала проверьте новые ключи собеседника'); return; }
  const m = { id: C.randomId(), peer: c.name, dir: 'out', text, ts: Date.now(), status: 'sending' };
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
    const key = await C.chatKey(state.identity, state.me.name, c.name, c.ecdh);
    const box = await C.encryptMessage(key, { from: state.me.name, to: c.name, id: m.id }, { type: 'text', text: m.text, ts: m.ts });
    await state.net.request({ t: 'send', id: m.id, to: c.name, ...box });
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
    let c;
    try { c = await ensureContact(p.from); } catch { return; }
    let text, ts = p.rts, bad = false;
    try {
      const key = await C.chatKey(state.identity, state.me.name, c.name, c.ecdh);
      const body = await C.decryptMessage(key, p);
      text = String(body.text ?? '');
      if (Number.isFinite(body.ts) && Math.abs(body.ts - p.rts) < 864e5) ts = body.ts;
    } catch {
      // возможно, у собеседника новые ключи — перепроверим
      const fresh = await ensureContact(p.from, { fresh: true }).catch(() => c);
      text = fresh.pending
        ? '⚠ Сообщение зашифровано новым ключом собеседника. Проверьте код безопасности.'
        : '⚠ Не удалось расшифровать сообщение';
      bad = true;
    }
    const m = { id: p.id, peer: c.name, dir: 'in', text, ts, bad };
    await messages.put(m);
    state.net.push({ t: 'ack', ids: [p.id] });
    if (state.active === c.name) appendBubble(m);
    await touchContact(c, text, ts, true);
    notify(c.name, text);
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
  $('dlg-add').showModal();
});
$('add-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  const name = $('add-name').value.trim().toLowerCase().replace(/^@/, '');
  if (name === state.me.name) { $('add-error').textContent = 'Это вы :)'; return; }
  try {
    await ensureContact(name);
    $('dlg-add').close();
    openChat(name);
  } catch (ex) {
    $('add-error').textContent = ex.message;
  }
});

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

// настройки
$('me-btn').addEventListener('click', openSettings);
function openSettings() {
  const ag = $('avatar-grid');
  const own = h('span', { class: 'avatar' });
  renderAvatar(own, state.me.name, '');
  const opts = [{ id: '', el: own }, ...state.assets.avatars.map((a) => ({ id: a.id, name: a.name, el: h('span', { class: 'avatar' }, h('img', { src: 'assets/' + a.file, alt: '' })) }))];
  ag.replaceChildren(...opts.map((o) => h('button', {
    type: 'button', title: o.name || 'Буква ника', class: 'pick' + (o.id === (state.me.avatar || '') ? ' on' : ''),
    onclick: async () => {
      try {
        await state.net.request({ t: 'profile', avatar: o.id });
        state.me.avatar = o.id; await kv.set('me', state.me); renderMe(); openSettings();
      } catch (e) { toast(e.message); }
    },
  }, o.el)));

  $('bg-grid').replaceChildren(...state.assets.backgrounds.map((b) => {
    const sw = h('span', { class: 'swatch' });
    if (b.file) { sw.style.backgroundImage = `url("assets/${b.file}")`; sw.style.backgroundSize = b.tile ? 'auto' : 'cover'; }
    return h('button', { type: 'button', class: 'pick' + (b.id === state.settings.bg ? ' on' : ''), title: b.name,
      onclick: () => { state.settings.bg = b.id; saveSettings(); openSettings(); } }, sw, h('small', {}, b.name));
  }));

  $('theme-row').replaceChildren(...state.assets.themes.map((t) => h('button', {
    type: 'button', class: 'btn' + (t.id === state.settings.theme ? ' primary' : ''),
    onclick: () => { state.settings.theme = t.id; saveSettings(); openSettings(); },
  }, t.name)));

  $('server-url').textContent = state.server || '';
  if (!$('dlg-settings').open) $('dlg-settings').showModal();
}

$('wipe-btn').addEventListener('click', async () => {
  if (!confirm('Удалить ключи и всю переписку с этого устройства? Восстановить аккаунт будет невозможно.')) return;
  state.net?.close();
  await wipeAll();
  location.reload();
});

// service worker (офлайн-оболочка для PWA)
if ('serviceWorker' in navigator && !isNative && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot().catch((e) => { console.error(e); toast('Ошибка запуска: ' + e.message); });
