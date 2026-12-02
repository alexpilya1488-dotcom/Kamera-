// Матрёшка — сервер-ретранслятор для мессенджера со сквозным шифрованием.
// Сервер НЕ видит текст сообщений: он хранит только публичные ключи
// пользователей и пересылает зашифрованные пакеты (iv + шифротекст).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto as crypto, scrypt as scryptCb, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';
import { promisify } from 'node:util';
const scrypt = promisify(scryptCb);
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'www');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PORT = Number(process.env.PORT || 8080);

const NAME_RE = /^[a-z0-9_]{3,24}$/;
const AVATAR_RE = /^[a-z0-9_-]{0,40}$/;
const B64_RE = /^[A-Za-z0-9+/=]+$/;
const MAX_FRAME = 96 * 1024;        // максимальный размер одного WS-кадра
const MAX_CT = 64 * 1024;           // максимальный размер шифротекста (base64)
const MAX_QUEUE = 2000;             // недоставленных сообщений на пользователя
const QUEUE_TTL = 30 * 24 * 3600e3; // 30 дней храним недоставленное

// ---------- хранилище ----------
// DATABASE_URL задан → храним состояние в Postgres (например, бесплатный Neon):
//   нужно для бесплатного тарифа Render, где файлы стираются при перезапуске.
// Иначе → JSON-файл в DATA_DIR.
const DATABASE_URL = process.env.DATABASE_URL || '';
let pool = null;
let db = { users: {}, queue: {} };

if (DATABASE_URL) {
  const { default: pg } = await import('pg');
  pool = new pg.Pool({ connectionString: DATABASE_URL, max: 3, idleTimeoutMillis: 30e3 });
  pool.on('error', (e) => console.error('Postgres:', e.message));
  await pool.query(`create table if not exists matreshka_state (
    id int primary key, data jsonb not null, updated_at timestamptz not null default now())`);
  const r = await pool.query('select data from matreshka_state where id = 1');
  if (r.rows[0]) db = r.rows[0].data;
  console.log(`Хранилище: Postgres (${Object.keys(db.users || {}).length} пользователей)`);
} else {
  try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { /* первый запуск */ }
  console.log(`Хранилище: файл ${DB_FILE}`);
}
db.users ||= {}; db.queue ||= {};
db.secret ||= randomBytes(32).toString('base64'); // для «фальшивой» соли несуществующих логинов

let saveTimer = null, saving = Promise.resolve(), dirty = false;
async function writeNow() {
  dirty = false;
  const json = JSON.stringify(db);
  if (pool) {
    await pool.query(
      `insert into matreshka_state (id, data, updated_at) values (1, $1::jsonb, now())
       on conflict (id) do update set data = excluded.data, updated_at = now()`, [json]);
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, DB_FILE);
  }
}
function flush() {
  clearTimeout(saveTimer); saveTimer = null;
  saving = saving.then(writeNow).catch((e) => { dirty = true; console.error('Сохранение не удалось:', e.message); });
  return saving;
}
function save() {
  dirty = true;
  if (!saveTimer) saveTimer = setTimeout(flush, pool ? 800 : 200);
}
// Хостинг перезапускает сервер сигналом SIGTERM — успеваем сохранить данные.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  console.log(`${sig}: сохраняю данные…`);
  if (dirty || saveTimer) await flush();
  await pool?.end().catch(() => {});
  process.exit(0);
});

function pruneQueues() {
  const now = Date.now();
  for (const [name, q] of Object.entries(db.queue)) {
    db.queue[name] = q.filter((m) => now - m.rts < QUEUE_TTL);
    if (!db.queue[name].length) delete db.queue[name];
  }
  save();
}
setInterval(pruneQueues, 3600e3).unref();

// ---------- криптография: проверка подписи при входе ----------
const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

async function verifySig(signSpkiB64, nonce, sigB64) {
  try {
    const key = await crypto.subtle.importKey(
      'spki', unb64(signSpkiB64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' }, key, unb64(sigB64), new TextEncoder().encode(nonce));
  } catch { return false; }
}

async function validSpki(b, alg) {
  if (typeof b !== 'string' || b.length > 400 || !B64_RE.test(b)) return false;
  try {
    await crypto.subtle.importKey('spki', unb64(b), { name: alg, namedCurve: 'P-256' }, true,
      alg === 'ECDSA' ? ['verify'] : []);
    return true;
  } catch { return false; }
}

// ---------- пароль ----------
// Клиент присылает не пароль, а производный ключ auth (PBKDF2 + HKDF на устройстве).
// Мы храним только scrypt-хэш от auth. Ключ для расшифровки резервной копии
// ключей выводится из пароля отдельно и на сервер не попадает.
const MIN_ITER = 100000;
async function hashAuth(authB64, saltB64) {
  return (await scrypt(Buffer.from(authB64, 'base64'), Buffer.from(saltB64, 'base64'), 32, { N: 16384, r: 8, p: 1 })).toString('base64');
}
function fakeSalt(name) {
  return createHmac('sha256', db.secret).update('salt|' + name).digest().subarray(0, 16).toString('base64');
}
const isB64 = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && B64_RE.test(v);

// Защита от подбора пароля: после 5 ошибок — пауза, растущая с каждой ошибкой.
const fails = new Map(); // name -> { n, until }
function lockedFor(name) {
  const f = fails.get(name);
  return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
}
function noteFail(name) {
  const f = fails.get(name) || { n: 0, until: 0 };
  f.n++;
  if (f.n >= 5) f.until = Date.now() + Math.min(2 ** (f.n - 5) * 30e3, 3600e3);
  fails.set(name, f);
}

// ---------- статика (веб-клиент) ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.normalize(path.join(WEB_DIR, p));
  if (!file.startsWith(WEB_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy':
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; " +
        "connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    fs.createReadStream(file).pipe(res);
  });
});

// ---------- WebSocket-протокол ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_FRAME });
const online = new Map(); // name -> Set<ws>

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function sendTo(name, obj) { for (const ws of online.get(name) || []) send(ws, obj); }

// Администраторы: переменная окружения ADMINS=логин1,логин2 (по умолчанию — haski).
// Админ управляет доступом (блокировка, запрет писать), но НЕ может читать
// переписку: сообщения зашифрованы ключами пользователей.
const ADMINS = new Set(String(process.env.ADMINS ?? 'haski').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean));
const isAdmin = (name) => ADMINS.has(name);

function publicUser(name) {
  const u = db.users[name];
  return u && { name, ecdh: u.ecdh, sign: u.sign, avatar: u.avatar || '' };
}

function privacyOf(u) {
  return { discoverable: u.discoverable !== false, showLastSeen: u.showLastSeen !== false };
}

function selfUser(name) {
  const u = db.users[name];
  return { ...publicUser(name), ...privacyOf(u), invite: ensureInvite(name), admin: isAdmin(name), muted: !!u.muted };
}

function ensureInvite(name) {
  const u = db.users[name];
  if (!u.invite) { u.invite = randomBytes(12).toString('base64url'); save(); }
  return u.invite;
}
function byInvite(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(token)) return null;
  return Object.keys(db.users).find((n) => db.users[n].invite === token) || null;
}

// Кому можно узнать ключи пользователя по логину: всем, если он виден в поиске;
// иначе — только тем, с кем он уже связан (переписка или приглашение).
function allow(a, b) {
  for (const [x, y] of [[a, b], [b, a]]) {
    const u = db.users[x];
    if (!u) continue;
    u.allow ||= [];
    if (!u.allow.includes(y)) { u.allow.push(y); if (u.allow.length > 5000) u.allow.shift(); save(); }
  }
}
function canSee(viewer, target) {
  const u = db.users[target];
  if (!u || u.banned) return false;
  return viewer === target || u.discoverable !== false || (u.allow || []).includes(viewer) || isAdmin(viewer);
}

// Статус «в сети»: взаимно — кто скрыл свой, не видит чужой.
function presenceFor(viewer, target) {
  const u = db.users[target], v = db.users[viewer];
  if (!u || !v || u.showLastSeen === false || v.showLastSeen === false) return { name: target, hidden: true };
  return { name: target, online: online.has(target), lastSeen: u.lastSeen || 0 };
}
const watchers = new Map(); // target -> Set<ws>
function notifyPresence(target) {
  for (const ws of watchers.get(target) || []) if (ws.user) send(ws, { t: 'presence', ...presenceFor(ws.user, target) });
}

function attach(ws, name) {
  ws.user = name;
  if (!online.has(name)) online.set(name, new Set());
  online.get(name).add(ws);
  db.users[name].lastSeen = Date.now();
  save();
  send(ws, { t: 'ready', me: selfUser(name) });
  for (const m of db.queue[name] || []) send(ws, { t: 'msg', ...m });
  notifyPresence(name);
}

function kick(name, msg) {
  for (const ws of online.get(name) || []) { send(ws, { t: 'kicked', msg }); ws.close(); }
}

const bannedMsg = (u) => 'Аккаунт заблокирован' + (u.banReason ? `: ${u.banReason}` : '');

wss.on('connection', (ws) => {
  ws.nonce = b64(crypto.getRandomValues(new Uint8Array(32)));
  ws.rate = { n: 0, at: Date.now() };
  ws.watching = new Set();
  send(ws, { t: 'challenge', nonce: ws.nonce });

  ws.on('message', async (raw) => {
    // простой лимит: 60 запросов за 10 секунд на соединение
    const now = Date.now();
    if (now - ws.rate.at > 10e3) ws.rate = { n: 0, at: now };
    if (++ws.rate.n > 60) return send(ws, { t: 'error', code: 'rate', msg: 'Слишком часто' });

    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    const reply = (obj) => send(ws, { rid: m.rid, ...obj });
    const fail = (code, msg) => reply({ t: 'error', code, msg });

    try {
      switch (m.t) {
        case 'register': {
          const name = String(m.name || '').toLowerCase();
          if (!NAME_RE.test(name)) return fail('name', 'Логин: 3–24 символа, латиница, цифры, _');
          if (db.users[name]) return fail('taken', 'Этот логин уже занят');
          if (!(await validSpki(m.ecdh, 'ECDH')) || !(await validSpki(m.sign, 'ECDSA')))
            return fail('key', 'Некорректный ключ');
          if (!isB64(m.salt, 64) || !isB64(m.auth, 64) || !Number.isInteger(m.iter) || m.iter < MIN_ITER || m.iter > 5e6)
            return fail('pass', 'Некорректные данные пароля');
          if (!m.backup || !isB64(m.backup.iv, 24) || !isB64(m.backup.ct, 4096)) return fail('backup', 'Некорректная копия ключей');
          if (!(await verifySig(m.sign, ws.nonce, m.sig))) return fail('sig', 'Подпись не прошла');
          if (db.users[name]) return fail('taken', 'Этот логин уже занят');
          const avatar = AVATAR_RE.test(m.avatar || '') ? (m.avatar || '') : '';
          const authSalt = randomBytes(16).toString('base64');
          db.users[name] = {
            ecdh: m.ecdh, sign: m.sign, avatar, created: now,
            salt: m.salt, iter: m.iter, authSalt, authHash: await hashAuth(m.auth, authSalt),
            backup: { iv: m.backup.iv, ct: m.backup.ct },
          };
          save();
          attach(ws, name);
          return reply({ t: 'ok' });
        }
        case 'prelogin': {
          // соль для PBKDF2; для несуществующего логина — правдоподобная фальшивая
          const name = String(m.name || '').toLowerCase();
          const u = db.users[name];
          return reply({ t: 'salt', salt: u?.salt || fakeSalt(name), iter: u?.iter || 600000 });
        }
        case 'plogin': {
          const name = String(m.name || '').toLowerCase();
          const wait = lockedFor(name);
          if (wait) return fail('locked', `Слишком много попыток. Подождите ${wait} с`);
          const u = db.users[name];
          const ok = u?.authHash && isB64(m.auth, 64) &&
            timingSafeEqual(Buffer.from(await hashAuth(m.auth, u.authSalt), 'base64'), Buffer.from(u.authHash, 'base64'));
          if (!ok) { noteFail(name); return fail('badpass', 'Неверный логин или пароль'); }
          fails.delete(name);
          if (u.banned) return fail('banned', bannedMsg(u));
          return reply({ t: 'backup', backup: u.backup, user: publicUser(name) });
        }
        case 'login': {
          const name = String(m.name || '').toLowerCase();
          const u = db.users[name];
          if (!u) return fail('nouser', 'Пользователь не найден');
          if (!(await verifySig(u.sign, ws.nonce, m.sig))) return fail('sig', 'Подпись не прошла');
          if (u.banned) return fail('banned', bannedMsg(u));
          attach(ws, name);
          return reply({ t: 'ok' });
        }
      }

      if (!ws.user) return fail('auth', 'Нужно войти');
      const me = db.users[ws.user];
      if (!me || me.banned) { ws.close(); return; }

      switch (m.t) {
        case 'lookup': {
          let name = String(m.name || '').toLowerCase();
          if (m.invite) {
            name = byInvite(m.invite);
            if (!name || db.users[name].banned) return fail('nouser', 'Приглашение недействительно');
            allow(ws.user, name);
          } else if (!canSee(ws.user, name)) return fail('nouser', 'Пользователь не найден');
          return reply({ t: 'user', user: publicUser(name) });
        }
        case 'search': {
          const q = String(m.q || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
          if (q.length < 2) return reply({ t: 'found', users: [] });
          const users = [];
          for (const [name, u] of Object.entries(db.users)) {
            if (name === ws.user || u.banned || u.discoverable === false || !name.startsWith(q)) continue;
            users.push({ name, avatar: u.avatar || '' });
            if (users.length >= 10) break;
          }
          return reply({ t: 'found', users });
        }
        case 'presence': {
          const name = String(m.name || '').toLowerCase();
          if (!canSee(ws.user, name)) return reply({ t: 'presence', name, hidden: true });
          if (!ws.watching.has(name) && ws.watching.size < 500) {
            ws.watching.add(name);
            if (!watchers.has(name)) watchers.set(name, new Set());
            watchers.get(name).add(ws);
          }
          return reply({ t: 'presence', ...presenceFor(ws.user, name) });
        }
        case 'profile': {
          if (m.avatar !== undefined) {
            if (!AVATAR_RE.test(m.avatar || '')) return fail('avatar', 'Некорректная аватарка');
            me.avatar = m.avatar || '';
          }
          if (typeof m.discoverable === 'boolean') me.discoverable = m.discoverable;
          if (typeof m.showLastSeen === 'boolean') { me.showLastSeen = m.showLastSeen; notifyPresence(ws.user); }
          if (m.resetInvite) delete me.invite;
          save();
          return reply({ t: 'me', me: selfUser(ws.user) });
        }
        case 'send': {
          const to = String(m.to || '').toLowerCase();
          const target = db.users[to];
          if (!target) return fail('nouser', 'Получатель не найден');
          if (me.muted) return fail('muted', 'Администратор запретил вам отправлять сообщения');
          if (target.banned) return fail('banned', 'Пользователь заблокирован');
          if (typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(m.id)) return fail('id', 'id');
          if (typeof m.iv !== 'string' || !B64_RE.test(m.iv) || m.iv.length > 24) return fail('iv', 'iv');
          if (typeof m.ct !== 'string' || !B64_RE.test(m.ct) || m.ct.length > MAX_CT) return fail('ct', 'Сообщение слишком большое');
          const q = (db.queue[to] ||= []);
          if (q.length >= MAX_QUEUE) return fail('full', 'Очередь получателя переполнена');
          allow(ws.user, to);
          const pkt = { id: m.id, from: ws.user, to, iv: m.iv, ct: m.ct, rts: now };
          if (!q.some((x) => x.id === pkt.id && x.from === pkt.from)) { q.push(pkt); me.sent = (me.sent || 0) + 1; }
          save();
          sendTo(to, { t: 'msg', ...pkt });
          return reply({ t: 'sent', id: m.id, rts: now });
        }
        case 'ack': {
          const ids = Array.isArray(m.ids) ? m.ids.slice(0, 500) : [];
          const q = db.queue[ws.user] || [];
          const done = q.filter((x) => ids.includes(x.id));
          db.queue[ws.user] = q.filter((x) => !ids.includes(x.id));
          if (!db.queue[ws.user].length) delete db.queue[ws.user];
          save();
          for (const d of done) sendTo(d.from, { t: 'delivered', id: d.id, to: ws.user });
          return;
        }
        case 'ping': return reply({ t: 'pong' });

        // ---------- администрирование ----------
        case 'admin.list': {
          if (!isAdmin(ws.user)) return fail('forbidden', 'Нет прав');
          const q = String(m.q || '').toLowerCase();
          const all = Object.entries(db.users).filter(([n]) => n.includes(q));
          const users = all
            .sort((a, b) => (b[1].lastSeen || b[1].created) - (a[1].lastSeen || a[1].created))
            .slice(0, 200)
            .map(([name, u]) => ({
              name, avatar: u.avatar || '', created: u.created, lastSeen: u.lastSeen || 0,
              online: online.has(name), banned: !!u.banned, banReason: u.banReason || '', muted: !!u.muted,
              admin: isAdmin(name), sent: u.sent || 0, queued: (db.queue[name] || []).length,
              discoverable: u.discoverable !== false,
            }));
          const stats = {
            users: Object.keys(db.users).length, online: online.size,
            banned: Object.values(db.users).filter((u) => u.banned).length,
            queued: Object.values(db.queue).reduce((s, q) => s + q.length, 0),
          };
          return reply({ t: 'admin.users', users, stats, total: all.length });
        }
        case 'admin.set': {
          if (!isAdmin(ws.user)) return fail('forbidden', 'Нет прав');
          const name = String(m.name || '').toLowerCase();
          const u = db.users[name];
          if (!u) return fail('nouser', 'Пользователь не найден');
          if (isAdmin(name)) return fail('forbidden', 'Нельзя ограничить администратора');
          if (typeof m.banned === 'boolean') {
            u.banned = m.banned;
            u.banReason = m.banned ? String(m.reason || '').slice(0, 200) : '';
            if (m.banned) kick(name, bannedMsg(u));
          }
          if (typeof m.muted === 'boolean') {
            u.muted = m.muted;
            for (const w of online.get(name) || []) send(w, { t: 'me', me: selfUser(name) });
          }
          save();
          console.log(`[admin] ${ws.user}: ${name} banned=${!!u.banned} muted=${!!u.muted}`);
          return reply({ t: 'ok' });
        }
      }
    } catch (e) {
      console.error(e);
      fail('server', 'Ошибка сервера');
    }
  });

  ws.on('close', () => {
    for (const n of ws.watching) watchers.get(n)?.delete(ws);
    if (!ws.user) return;
    const set = online.get(ws.user);
    set?.delete(ws);
    if (set && !set.size) {
      online.delete(ws.user);
      if (db.users[ws.user]) { db.users[ws.user].lastSeen = Date.now(); save(); }
      notifyPresence(ws.user);
    }
  });
});

// Пинг соединений раз в 25 с: прокси хостинга не рвут «тихие» WebSocket'ы,
// а «мёртвые» соединения закрываются.
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.alive === false) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 25e3).unref();
wss.on('connection', (ws) => { ws.alive = true; ws.on('pong', () => { ws.alive = true; }); });

// Бесплатный Render усыпляет сервер после 15 минут без входящих запросов.
// Раз в 10 минут обращаемся к себе по внешнему адресу (Render задаёт RENDER_EXTERNAL_URL).
const SELF_URL = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || '';
if (SELF_URL && process.env.KEEPALIVE !== 'off') {
  setInterval(() => {
    fetch(SELF_URL.replace(/\/$/, '') + '/health', { signal: AbortSignal.timeout(20e3) })
      .catch((e) => console.warn('keep-alive:', e.message));
  }, 10 * 60e3);
  console.log(`Keep-alive: ${SELF_URL}/health каждые 10 минут`);
}

server.listen(PORT, () => {
  console.log(`Матрёшка: http://localhost:${PORT}`);
  if (ADMINS.size) console.log(`Администраторы: ${[...ADMINS].join(', ')}`);
  for (const a of ADMINS) if (!db.users[a])
    console.warn(`⚠ Логин администратора «${a}» ещё не зарегистрирован — зарегистрируйте его первым, пока его не занял кто-то другой!`);
});
