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

// ---------- хранилище (JSON-файл, без нативных зависимостей) ----------
let db = { users: {}, queue: {} };
try {
  db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  db.users ||= {}; db.queue ||= {};
} catch { /* первый запуск */ }
db.secret ||= randomBytes(32).toString('base64'); // для «фальшивой» соли несуществующих ников

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  }, 200);
}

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
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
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

function publicUser(name) {
  const u = db.users[name];
  return u && { name, ecdh: u.ecdh, sign: u.sign, avatar: u.avatar || '' };
}

function attach(ws, name) {
  ws.user = name;
  if (!online.has(name)) online.set(name, new Set());
  online.get(name).add(ws);
  send(ws, { t: 'ready', me: publicUser(name) });
  for (const m of db.queue[name] || []) send(ws, { t: 'msg', ...m });
}

wss.on('connection', (ws) => {
  ws.nonce = b64(crypto.getRandomValues(new Uint8Array(32)));
  ws.rate = { n: 0, at: Date.now() };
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
          if (!NAME_RE.test(name)) return fail('name', 'Ник: 3–24 символа, латиница, цифры, _');
          if (db.users[name]) return fail('taken', 'Этот ник уже занят');
          if (!(await validSpki(m.ecdh, 'ECDH')) || !(await validSpki(m.sign, 'ECDSA')))
            return fail('key', 'Некорректный ключ');
          if (!isB64(m.salt, 64) || !isB64(m.auth, 64) || !Number.isInteger(m.iter) || m.iter < MIN_ITER || m.iter > 5e6)
            return fail('pass', 'Некорректные данные пароля');
          if (!m.backup || !isB64(m.backup.iv, 24) || !isB64(m.backup.ct, 4096)) return fail('backup', 'Некорректная копия ключей');
          if (!(await verifySig(m.sign, ws.nonce, m.sig))) return fail('sig', 'Подпись не прошла');
          if (db.users[name]) return fail('taken', 'Этот ник уже занят');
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
          // соль для PBKDF2; для несуществующего ника — правдоподобная фальшивая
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
          return reply({ t: 'backup', backup: u.backup, user: publicUser(name) });
        }
        case 'login': {
          const name = String(m.name || '').toLowerCase();
          const u = db.users[name];
          if (!u) return fail('nouser', 'Пользователь не найден');
          if (!(await verifySig(u.sign, ws.nonce, m.sig))) return fail('sig', 'Подпись не прошла');
          attach(ws, name);
          return reply({ t: 'ok' });
        }
      }

      if (!ws.user) return fail('auth', 'Нужно войти');

      switch (m.t) {
        case 'lookup': {
          const u = publicUser(String(m.name || '').toLowerCase());
          return u ? reply({ t: 'user', user: u }) : fail('nouser', 'Пользователь не найден');
        }
        case 'profile': {
          if (!AVATAR_RE.test(m.avatar || '')) return fail('avatar', 'Некорректная аватарка');
          db.users[ws.user].avatar = m.avatar || '';
          save();
          return reply({ t: 'ok' });
        }
        case 'send': {
          const to = String(m.to || '').toLowerCase();
          if (!db.users[to]) return fail('nouser', 'Получатель не найден');
          if (typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(m.id)) return fail('id', 'id');
          if (typeof m.iv !== 'string' || !B64_RE.test(m.iv) || m.iv.length > 24) return fail('iv', 'iv');
          if (typeof m.ct !== 'string' || !B64_RE.test(m.ct) || m.ct.length > MAX_CT) return fail('ct', 'Сообщение слишком большое');
          const q = (db.queue[to] ||= []);
          if (q.length >= MAX_QUEUE) return fail('full', 'Очередь получателя переполнена');
          const pkt = { id: m.id, from: ws.user, to, iv: m.iv, ct: m.ct, rts: now };
          if (!q.some((x) => x.id === pkt.id && x.from === pkt.from)) q.push(pkt);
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
      }
    } catch (e) {
      console.error(e);
      fail('server', 'Ошибка сервера');
    }
  });

  ws.on('close', () => {
    if (!ws.user) return;
    const set = online.get(ws.user);
    set?.delete(ws);
    if (set && !set.size) online.delete(ws.user);
  });
});

server.listen(PORT, () => {
  console.log(`Матрёшка: http://localhost:${PORT}  (данные: ${DB_FILE})`);
});
