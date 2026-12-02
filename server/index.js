// Матрёшка — запуск сервера на обычном Node.js (для своего компьютера/VPS и тестов).
// Основной хостинг — Cloudflare Workers (см. worker/), логика общая: server/core.js.
//
// Переменные: PORT, DATA_DIR (файл db.json), DATABASE_URL (Postgres вместо файла),
// ADMINS (логины администраторов через запятую, по умолчанию haski).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { createHub, MAX_FRAME, DEFAULT_ICE } from './core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'www');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PORT = Number(process.env.PORT || 8080);
// ICE_SERVERS — JSON со STUN/TURN для звонков, например [{"urls":"turn:host:3478","username":"u","credential":"p"}]
const ICE = process.env.ICE_SERVERS ? JSON.parse(process.env.ICE_SERVERS) : DEFAULT_ICE;
const ADMINS = new Set(String(process.env.ADMINS ?? 'haski').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean));

// ---------- хранилище: весь db одним JSON (файл или строка в Postgres) ----------
const DATABASE_URL = process.env.DATABASE_URL || '';
let pool = null;
let db = { users: {}, queue: {}, groups: {}, blobs: {}, meta: {} };
if (DATABASE_URL) {
  const { default: pg } = await import('pg');
  pool = new pg.Pool({ connectionString: DATABASE_URL, max: 3, idleTimeoutMillis: 30e3 });
  pool.on('error', (e) => console.error('Postgres:', e.message));
  await pool.query(`create table if not exists matreshka_state (
    id int primary key, data jsonb not null, updated_at timestamptz not null default now())`);
  await pool.query('create table if not exists matreshka_blobs (k text primary key, v text not null)');
  const r = await pool.query('select data from matreshka_state where id = 1');
  if (r.rows[0]) db = r.rows[0].data;
  console.log(`Хранилище: Postgres (${Object.keys(db.users || {}).length} пользователей)`);
} else {
  try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { /* первый запуск */ }
  console.log(`Хранилище: файл ${DB_FILE}`);
}

let saveTimer = null, saving = Promise.resolve(), dirty = false;
async function writeNow() {
  dirty = false;
  const json = JSON.stringify(db);
  if (pool) {
    await pool.query(`insert into matreshka_state (id, data, updated_at) values (1, $1::jsonb, now())
      on conflict (id) do update set data = excluded.data, updated_at = now()`, [json]);
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DB_FILE + '.tmp', json);
    fs.renameSync(DB_FILE + '.tmp', DB_FILE);
  }
}
function flush() {
  clearTimeout(saveTimer); saveTimer = null;
  saving = saving.then(writeNow).catch((e) => { dirty = true; console.error('Сохранение не удалось:', e.message); });
  return saving;
}
function save() { dirty = true; if (!saveTimer) saveTimer = setTimeout(flush, pool ? 800 : 200); }
// файлы и фото — отдельно от основного состояния (Postgres-таблица или папка blobs/)
const BLOB_DIR = path.join(DATA_DIR, 'blobs');
const blobFile = (k) => path.join(BLOB_DIR, k.replace(/[^A-Za-z0-9_-]/g, '_'));
const store = {
  user: save, queueAdd: save, queueDel: save, group: save, meta: save, blobMeta: save,
  async blobPut(k, v) {
    if (pool) return pool.query('insert into matreshka_blobs (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v', [k, v]);
    await fs.promises.mkdir(BLOB_DIR, { recursive: true });
    await fs.promises.writeFile(blobFile(k), v);
  },
  async blobGet(k) {
    if (pool) return (await pool.query('select v from matreshka_blobs where k = $1', [k])).rows[0]?.v;
    return fs.promises.readFile(blobFile(k), 'utf8').catch(() => undefined);
  },
  blobDel(ks) {
    if (pool) return pool.query('delete from matreshka_blobs where k = any($1)', [ks]).catch(() => {});
    for (const k of ks) fs.promises.unlink(blobFile(k)).catch(() => {});
  },
};

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  if (dirty || saveTimer) await flush();
  await pool?.end().catch(() => {});
  process.exit(0);
});

// ---------- статика (веб-клиент) ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; " +
    "connect-src 'self' ws: wss:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.normalize(path.join(WEB_DIR, p));
  if (!file.startsWith(WEB_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache', ...SECURITY_HEADERS });
    fs.createReadStream(file).pipe(res);
  });
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_FRAME });
const conns = new Set();
const hub = createHub({ db, store, transport: { all: () => [...conns] }, admins: ADMINS, iceServers: ICE });

wss.on('connection', (ws) => {
  const c = { data: {}, persist() {}, send: (s) => ws.readyState === 1 && ws.send(s), close: () => ws.close() };
  conns.add(c);
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', (raw, isBinary) => { if (!isBinary) hub.onMessage(c, raw.toString()); });
  ws.on('close', () => { conns.delete(c); hub.onClose(c); });
  hub.onOpen(c);
});

// пинг соединений: прокси не рвут «тихие» WebSocket'ы, «мёртвые» закрываются
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.alive === false) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 25e3).unref();
setInterval(() => hub.prune(), 3600e3).unref();

server.listen(PORT, () => {
  console.log(`Матрёшка: http://localhost:${PORT}`);
  if (ADMINS.size) console.log(`Администраторы: ${[...ADMINS].join(', ')}`);
  for (const a of ADMINS) if (!db.users?.[a])
    console.warn(`⚠ Логин администратора «${a}» ещё не зарегистрирован — зарегистрируйте его первым, пока его не занял кто-то другой!`);
});
