// Матрёшка — ядро сервера-ретранслятора (общее для Cloudflare и Node).
//
// Сервер НЕ видит текст сообщений: он хранит публичные ключи пользователей,
// зашифрованную паролем копию их приватных ключей и пересылает зашифрованные
// пакеты (iv + шифротекст).
//
// Ядро не знает, где оно запущено. Ему передают:
//   db         — состояние { users, queue, groups, meta } (уже загруженное из хранилища);
//   store      — куда сохранять изменения: user(name), queueAdd(pkt), queueDel(pkts), group(id), meta(),
//                blobMeta(id), а также хранилище больших данных (файлы, фото):
//                blobPut(key, str), blobGet(key) → Promise<str|undefined>, blobDel(keys).
//   transport  — all(): список соединений; у соединения: data (объект состояния),
//                persist() (сохранить data), send(string), close().
//   admins     — Set логинов администраторов.
//   iceServers — STUN/TURN-серверы для звонков (передаются клиентам).
//
// Группы и закрытые каналы шифруются сквозным шифрованием: отправитель шифрует
// сообщение отдельно для каждого участника, сервер лишь раскладывает копии.
// Открытые каналы — публичные: их посты хранятся на сервере открытым текстом,
// чтобы новые подписчики видели историю (как публичная страница).

export const NAME_RE = /^[a-z0-9_]{3,24}$/;
const AVATAR_RE = /^[a-z0-9_-]{0,40}$/;
// аватарки-награды: id → сколько друзей нужно пригласить
export const REWARD_AVATARS = { a_matreshka: 3 };
const REF_WINDOW = 7 * 24 * 3600e3; // друг засчитывается, если его аккаунту меньше недели
const B64_RE = /^[A-Za-z0-9+/=]+$/;
export const MAX_FRAME = 96 * 1024;  // максимальный размер одного WS-кадра
const MAX_CT = 64 * 1024;            // максимальный размер шифротекста (base64)
const MAX_QUEUE = 2000;              // недоставленных сообщений на пользователя
export const QUEUE_TTL = 30 * 24 * 3600e3; // 30 дней храним недоставленное
const MIN_ITER = 100000;
const MAX_WATCH = 60;                // за сколькими статусами «в сети» следит одно соединение
export const MAX_GROUP = 200;        // участников в группе / закрытом канале (шифрование на каждого)
const MAX_OPEN_CHANNEL = 100000;     // подписчиков открытого канала
const MAX_POSTS = 300;               // постов открытого канала хранится на сервере
const MAX_POST_LEN = 4000;
const MAX_GROUPS_PER_USER = 300;
const GID_RE = /^[A-Za-z0-9_-]{8,24}$/;
// Файлы шифруются на устройстве случайным ключом и загружаются кусками; ключ
// уходит получателям внутри зашифрованного сообщения — сервер хранит шифротекст.
export const CHUNK = 64 * 1024;      // байт открытого текста в куске
const MAX_FILE = 25 * 1024 * 1024;
const MAX_CHUNKS = Math.ceil(MAX_FILE / CHUNK) + 1;
const BLOB_TTL = 30 * 24 * 3600e3;   // файлы хранятся 30 дней
const USER_QUOTA = 500 * 1024 * 1024; // активных файлов на пользователя
const MAX_PHOTO = 64 * 1024;         // аватарка (сжатая на устройстве)
const BLOB_ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
export const DEFAULT_ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

export const b64 = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
const randUrl = (n) => b64(rand(n)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const isB64 = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && B64_RE.test(v);

function isImage(b64s) {
  try {
    const h = atob(b64s.slice(0, 24));
    const c = (i) => h.charCodeAt(i);
    return (c(0) === 0xff && c(1) === 0xd8 && c(2) === 0xff)
      || (c(0) === 0x89 && h.slice(1, 4) === 'PNG')
      || (h.slice(0, 4) === 'RIFF' && h.slice(8, 12) === 'WEBP');
  } catch { return false; }
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function verifySig(signSpkiB64, nonce, sigB64) {
  try {
    const key = await subtle.importKey('spki', unb64(signSpkiB64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64(sigB64), enc.encode(nonce));
  } catch { return false; }
}

async function validSpki(b, alg) {
  if (!isB64(b, 400)) return false;
  try {
    await subtle.importKey('spki', unb64(b), { name: alg, namedCurve: 'P-256' }, true, alg === 'ECDSA' ? ['verify'] : []);
    return true;
  } catch { return false; }
}

// Клиент присылает не пароль, а производный ключ auth (PBKDF2 600 000 + HKDF на
// устройстве, 256 бит). Храним SHA-256(соль + auth): перебор пароля по этому хэшу
// всё равно упирается в PBKDF2 на каждую попытку. Ключ, которым зашифрована
// резервная копия ключей, выводится из пароля отдельно и сюда не попадает.
async function hashAuth(authB64, saltB64) {
  const salt = unb64(saltB64), auth = unb64(authB64);
  const buf = new Uint8Array(salt.length + auth.length);
  buf.set(salt); buf.set(auth, salt.length);
  return b64(await subtle.digest('SHA-256', buf));
}

export function createHub({ db, store, transport, admins = new Set(), log = console, iceServers = DEFAULT_ICE }) {
  db.users ||= {}; db.queue ||= {}; db.meta ||= {}; db.groups ||= {}; db.blobs ||= {};
  if (!db.meta.secret) { db.meta.secret = b64(rand(32)); store.meta(); }

  const isAdmin = (name) => admins.has(name);
  const conns = () => transport.all();
  const connsOf = (name) => conns().filter((c) => c.data.user === name);
  const isOnline = (name) => connsOf(name).length > 0;
  const send = (c, obj) => { try { c.send(JSON.stringify(obj)); } catch { /* соединение закрыто */ } };
  const sendTo = (name, obj) => { for (const c of connsOf(name)) send(c, obj); };
  const touch = (name) => store.user(name);

  let hmacKey = null;
  async function fakeSalt(name) {
    hmacKey ||= await subtle.importKey('raw', unb64(db.meta.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return b64(new Uint8Array(await subtle.sign('HMAC', hmacKey, enc.encode('salt|' + name))).subarray(0, 16));
  }

  // Защита от подбора пароля: после 5 ошибок — пауза, растущая с каждой ошибкой.
  const fails = new Map();
  const lockedFor = (name) => {
    const f = fails.get(name);
    return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
  };
  const noteFail = (name) => {
    const f = fails.get(name) || { n: 0, until: 0 };
    f.n++;
    if (f.n >= 5) f.until = Date.now() + Math.min(2 ** (f.n - 5) * 30e3, 3600e3);
    fails.set(name, f);
  };

  const publicUser = (name) => {
    const u = db.users[name];
    return u && { name, ecdh: u.ecdh, sign: u.sign, avatar: u.avatar || '' };
  };
  const ensureInvite = (name) => {
    const u = db.users[name];
    if (!u.invite) { u.invite = randUrl(12); touch(name); }
    return u.invite;
  };
  const selfUser = (name) => {
    const u = db.users[name];
    return {
      ...publicUser(name), discoverable: u.discoverable !== false, showLastSeen: u.showLastSeen !== false,
      invite: ensureInvite(name), admin: isAdmin(name), muted: !!u.muted,
      referrals: (u.referrals || []).length, photo: u.photo || 0,
    };
  };
  const byInvite = (token) => {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(token)) return null;
    return Object.keys(db.users).find((n) => db.users[n].invite === token) || null;
  };

  // Кому можно узнать ключи пользователя по логину: всем, если он виден в поиске;
  // иначе — только тем, с кем он уже связан (переписка или приглашение).
  function allow(a, b) {
    for (const [x, y] of [[a, b], [b, a]]) {
      const u = db.users[x];
      if (!u) continue;
      u.allow ||= [];
      if (!u.allow.includes(y)) { u.allow.push(y); if (u.allow.length > 5000) u.allow.shift(); touch(x); }
    }
  }
  // Приглашённый друг: новый аккаунт впервые открыл чужую ссылку-приглашение.
  // Каждого засчитываем только одному пригласившему.
  function countReferral(friend, inviter) {
    const f = db.users[friend], inv = db.users[inviter];
    if (!f || !inv || friend === inviter || f.invitedBy) return;
    if (Date.now() - (f.created || 0) > REF_WINDOW) return;
    f.invitedBy = inviter; touch(friend);
    inv.referrals ||= [];
    if (!inv.referrals.includes(friend)) inv.referrals.push(friend);
    touch(inviter);
    for (const x of conns()) if (x.data.user === inviter) x.send(JSON.stringify({ t: 'me', me: selfUser(inviter) }));
  }

  // участники одной группы видят друг друга (нужны ключи для шифрования)
  const shareGroup = (a, b) => {
    const ga = db.users[a]?.groups || [];
    return ga.some((id) => db.groups[id]?.members.includes(b));
  };
  const canSee = (viewer, target) => {
    const u = db.users[target];
    if (!u || u.banned) return false;
    return viewer === target || u.discoverable !== false || (u.allow || []).includes(viewer) || isAdmin(viewer) || shareGroup(viewer, target);
  };

  // ---------- группы и каналы ----------
  const touchGroup = (id) => store.group(id);
  const isE2E = (g) => !(g.kind === 'channel' && g.open);
  const isGAdmin = (g, name) => g.owner === name || g.admins.includes(name);
  const groupView = (g, viewer) => {
    const member = g.members.includes(viewer);
    const admin = isGAdmin(g, viewer);
    const v = {
      id: g.id, kind: g.kind, title: g.title, about: g.about, open: g.open, owner: g.owner,
      admins: g.admins, count: g.members.length, member, role: g.owner === viewer ? 'owner' : admin ? 'admin' : member ? 'member' : '',
      created: g.created, photo: g.photo || 0,
    };
    // список участников: в группе — всем участникам, в канале — только админам
    if (member && (g.kind === 'group' || admin)) v.members = g.members;
    if (member && (admin || g.open)) v.invite = g.invite;
    return v;
  };
  const notifyGroup = (g, extra = []) => {
    for (const n of new Set([...g.members, ...extra])) for (const c of connsOf(n)) send(c, { t: 'g.update', group: groupView(g, n) });
  };
  const userGroups = (name) => (db.users[name].groups ||= []);
  function addMember(g, name) {
    if (g.members.includes(name)) return;
    g.members.push(name);
    const ug = userGroups(name);
    if (!ug.includes(g.id)) ug.push(g.id);
    touch(name); touchGroup(g.id);
  }
  function removeMember(g, name) {
    g.members = g.members.filter((x) => x !== name);
    g.admins = g.admins.filter((x) => x !== name);
    const u = db.users[name];
    if (u?.groups) { u.groups = u.groups.filter((x) => x !== g.id); touch(name); }
    if (g.owner === name) g.owner = g.admins[0] || g.members[0] || '';
    if (!g.members.length) { delete db.groups[g.id]; store.group(g.id); return; }
    touchGroup(g.id);
  }
  const findGroup = (m) => {
    if (m.invite) {
      if (typeof m.invite !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(m.invite)) return null;
      return Object.values(db.groups).find((g) => g.invite === m.invite) || null;
    }
    return GID_RE.test(m.id || '') ? db.groups[m.id] || null : null;
  };
  const cleanTitle = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 64);
  const cleanAbout = (t) => String(t || '').trim().slice(0, 300);

  // Статус «в сети»: взаимно — кто скрыл свой, не видит чужой.
  const presenceFor = (viewer, target) => {
    const u = db.users[target], v = db.users[viewer];
    if (!u || !v || u.showLastSeen === false || v.showLastSeen === false) return { name: target, hidden: true };
    return { name: target, online: isOnline(target), lastSeen: u.lastSeen || 0 };
  };
  const notifyPresence = (target) => {
    for (const c of conns()) if (c.data.user && (c.data.watch || []).includes(target)) send(c, { t: 'presence', ...presenceFor(c.data.user, target) });
  };

  const bannedMsg = (u) => 'Аккаунт заблокирован' + (u.banReason ? `: ${u.banReason}` : '');

  function attach(c, name) {
    const wasOnline = isOnline(name);
    c.data.user = name;
    c.persist();
    db.users[name].lastSeen = Date.now();
    touch(name);
    send(c, { t: 'ready', me: selfUser(name), iceServers });
    for (const m of db.queue[name] || []) send(c, { t: 'msg', ...m });
    if (!wasOnline) notifyPresence(name);
  }

  function kick(name, msg) {
    for (const c of connsOf(name)) { send(c, { t: 'kicked', msg }); try { c.close(); } catch {} }
  }

  function onOpen(c) {
    c.data.nonce = b64(rand(32));
    c.data.watch = [];
    c.persist();
    send(c, { t: 'challenge', nonce: c.data.nonce });
  }

  function onClose(c) {
    const name = c.data.user;
    if (!name || !db.users[name]) return;
    // соединение уже убрано из transport.all()
    if (!connsOf(name).filter((x) => x !== c).length) {
      db.users[name].lastSeen = Date.now();
      touch(name);
      notifyPresence(name);
    }
  }

  const rate = new WeakMap();

  async function onMessage(c, raw) {
    // простой лимит: 60 запросов за 10 секунд на соединение
    const now = Date.now();
    let r = rate.get(c);
    if (!r || now - r.at > 10e3) { r = { n: 0, b: 0, at: now }; rate.set(c, r); }
    // куски файлов — отдельный, более щедрый лимит
    const isBlob = typeof raw === 'string' && (raw.startsWith('{"t":"blob.put"') || raw.startsWith('{"t":"blob.get"'));
    if (isBlob ? ++r.b > 600 : ++r.n > 60) return send(c, { t: 'error', code: 'rate', msg: 'Слишком часто', rid: (raw.match(/"rid":(\d+)/) || [])[1] * 1 || undefined });
    if (typeof raw !== 'string' || raw.length > MAX_FRAME) return;

    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    const reply = (obj) => send(c, { rid: m.rid, ...obj });
    const fail = (code, msg) => reply({ t: 'error', code, msg });

    try {
      switch (m.t) {
        case 'ping': return m.rid ? reply({ t: 'pong' }) : undefined;
        case 'register': {
          const name = String(m.name || '').toLowerCase();
          if (!NAME_RE.test(name)) return fail('name', 'Логин: 3–24 символа, латиница, цифры, _');
          if (db.users[name]) return fail('taken', 'Этот логин уже занят');
          if (!(await validSpki(m.ecdh, 'ECDH')) || !(await validSpki(m.sign, 'ECDSA'))) return fail('key', 'Некорректный ключ');
          if (!isB64(m.salt, 64) || !isB64(m.auth, 64) || !Number.isInteger(m.iter) || m.iter < MIN_ITER || m.iter > 5e6)
            return fail('pass', 'Некорректные данные пароля');
          if (!m.backup || !isB64(m.backup.iv, 24) || !isB64(m.backup.ct, 4096)) return fail('backup', 'Некорректная копия ключей');
          if (!(await verifySig(m.sign, c.data.nonce, m.sig))) return fail('sig', 'Подпись не прошла');
          if (db.users[name]) return fail('taken', 'Этот логин уже занят');
          const avatar = AVATAR_RE.test(m.avatar || '') ? (m.avatar || '') : '';
          const authSalt = b64(rand(16));
          db.users[name] = {
            ecdh: m.ecdh, sign: m.sign, avatar, created: now,
            salt: m.salt, iter: m.iter, authSalt, authHash: await hashAuth(m.auth, authSalt),
            backup: { iv: m.backup.iv, ct: m.backup.ct },
          };
          touch(name);
          attach(c, name);
          return reply({ t: 'ok' });
        }
        case 'prelogin': {
          // соль для PBKDF2; для несуществующего логина — правдоподобная фальшивая
          const name = String(m.name || '').toLowerCase();
          const u = db.users[name];
          return reply({ t: 'salt', salt: u?.salt || (await fakeSalt(name)), iter: u?.iter || 600000 });
        }
        case 'plogin': {
          const name = String(m.name || '').toLowerCase();
          const wait = lockedFor(name);
          if (wait) return fail('locked', `Слишком много попыток. Подождите ${wait} с`);
          const u = db.users[name];
          const ok = u?.authHash && isB64(m.auth, 64) && sameBytes(await hashAuth(m.auth, u.authSalt), u.authHash);
          if (!ok) { noteFail(name); return fail('badpass', 'Неверный логин или пароль'); }
          fails.delete(name);
          if (u.banned) return fail('banned', bannedMsg(u));
          return reply({ t: 'backup', backup: u.backup, user: publicUser(name) });
        }
        case 'login': {
          const name = String(m.name || '').toLowerCase();
          const u = db.users[name];
          if (!u) return fail('nouser', 'Пользователь не найден');
          if (!(await verifySig(u.sign, c.data.nonce, m.sig))) return fail('sig', 'Подпись не прошла');
          if (u.banned) return fail('banned', bannedMsg(u));
          attach(c, name);
          return reply({ t: 'ok' });
        }
      }

      if (!c.data.user) return fail('auth', 'Нужно войти');
      const meName = c.data.user;
      const me = db.users[meName];
      if (!me || me.banned) { try { c.close(); } catch {} return; }

      switch (m.t) {
        case 'lookup': {
          let name = String(m.name || '').toLowerCase();
          if (m.invite) {
            name = byInvite(m.invite);
            if (!name || db.users[name].banned) return fail('nouser', 'Приглашение недействительно');
            allow(meName, name);
            countReferral(meName, name);
          } else if (!canSee(meName, name)) return fail('nouser', 'Пользователь не найден');
          return reply({ t: 'user', user: publicUser(name) });
        }
        case 'search': {
          const q = String(m.q || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
          if (q.length < 2) return reply({ t: 'found', users: [] });
          const users = [];
          for (const [name, u] of Object.entries(db.users)) {
            if (name === meName || u.banned || u.discoverable === false || !name.startsWith(q)) continue;
            users.push({ name, avatar: u.avatar || '' });
            if (users.length >= 10) break;
          }
          return reply({ t: 'found', users });
        }
        case 'presence': {
          const name = String(m.name || '').toLowerCase();
          if (!canSee(meName, name)) return reply({ t: 'presence', name, hidden: true });
          const w = c.data.watch || (c.data.watch = []);
          if (!w.includes(name)) { w.push(name); if (w.length > MAX_WATCH) w.shift(); c.persist(); }
          return reply({ t: 'presence', ...presenceFor(meName, name) });
        }
        case 'profile': {
          if (m.avatar !== undefined) {
            if (!AVATAR_RE.test(m.avatar || '')) return fail('avatar', 'Некорректная аватарка');
            if ((m.avatar || '').startsWith('ph-') && m.avatar !== 'ph-' + me.photo) return fail('avatar', 'Сначала загрузите фото');
            const need = REWARD_AVATARS[m.avatar];
            if (need && !isAdmin(meName) && (me.referrals || []).length < need)
              return fail('locked', `Эта аватарка откроется, когда вы пригласите ${need} друзей`);
            me.avatar = m.avatar || '';
          }
          if (typeof m.discoverable === 'boolean') me.discoverable = m.discoverable;
          if (typeof m.showLastSeen === 'boolean') me.showLastSeen = m.showLastSeen;
          if (m.resetInvite) delete me.invite;
          touch(meName);
          if (typeof m.showLastSeen === 'boolean') notifyPresence(meName);
          return reply({ t: 'me', me: selfUser(meName) });
        }
        case 'send': {
          const to = String(m.to || '').toLowerCase();
          const target = db.users[to];
          if (!target) return fail('nouser', 'Получатель не найден');
          if (me.muted) return fail('muted', 'Администратор запретил вам отправлять сообщения');
          if (target.banned) return fail('banned', 'Пользователь заблокирован');
          if (typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(m.id)) return fail('id', 'id');
          if (!isB64(m.iv, 24)) return fail('iv', 'iv');
          if (!isB64(m.ct, MAX_CT)) return fail('ct', 'Сообщение слишком большое');
          const q = (db.queue[to] ||= []);
          if (q.length >= MAX_QUEUE) return fail('full', 'Очередь получателя переполнена');
          allow(meName, to);
          const pkt = { id: m.id, from: meName, to, iv: m.iv, ct: m.ct, rts: now };
          if (!q.some((x) => x.id === pkt.id && x.from === pkt.from)) {
            q.push(pkt);
            store.queueAdd(pkt);
            me.sent = (me.sent || 0) + 1;
            touch(meName);
          }
          sendTo(to, { t: 'msg', ...pkt });
          return reply({ t: 'sent', id: m.id, rts: now });
        }
        case 'ack': {
          const ids = Array.isArray(m.ids) ? m.ids.slice(0, 500) : [];
          const q = db.queue[meName] || [];
          const done = q.filter((x) => ids.includes(x.id));
          if (!done.length) return;
          db.queue[meName] = q.filter((x) => !ids.includes(x.id));
          if (!db.queue[meName].length) delete db.queue[meName];
          store.queueDel(done);
          for (const d of done) sendTo(d.from, { t: 'delivered', id: d.id, to: meName });
          return;
        }

        // ---------- группы и каналы ----------
        case 'g.create': {
          const kind = m.kind === 'channel' ? 'channel' : 'group';
          const title = cleanTitle(m.title);
          if (!title) return fail('title', 'Введите название');
          if (me.muted) return fail('muted', 'Администратор запретил вам отправлять сообщения');
          if (userGroups(meName).length >= MAX_GROUPS_PER_USER) return fail('limit', 'Слишком много групп');
          const g = {
            id: randUrl(9), kind, title, about: cleanAbout(m.about), open: !!m.open, owner: meName,
            admins: [], members: [], invite: randUrl(12), created: now,
          };
          if (kind === 'channel' && g.open) g.posts = [];
          db.groups[g.id] = g;
          addMember(g, meName);
          return reply({ t: 'group', group: groupView(g, meName) });
        }
        case 'g.get': {
          const g = findGroup(m);
          if (!g || (!g.open && !g.members.includes(meName) && !m.invite)) return fail('nogroup', 'Группа не найдена');
          return reply({ t: 'group', group: groupView(g, meName) });
        }
        case 'g.mine': {
          const ids = userGroups(meName).filter((id) => db.groups[id]?.members.includes(meName));
          return reply({ t: 'groups', groups: ids.map((id) => groupView(db.groups[id], meName)) });
        }
        case 'g.search': {
          const q = String(m.q || '').toLowerCase().trim();
          if (q.length < 2) return reply({ t: 'groups', groups: [] });
          const out = [];
          for (const g of Object.values(db.groups)) {
            if (!g.open || !g.title.toLowerCase().includes(q)) continue;
            out.push(groupView(g, meName));
            if (out.length >= 10) break;
          }
          return reply({ t: 'groups', groups: out });
        }
        case 'g.join': {
          const g = findGroup(m);
          if (!g) return fail('nogroup', m.invite ? 'Ссылка-приглашение недействительна' : 'Группа не найдена');
          if (!g.open && !(m.invite && g.invite === m.invite)) return fail('closed', 'Это закрытая группа: вступить можно только по приглашению');
          if (!g.members.includes(meName)) {
            if (g.members.length >= (isE2E(g) ? MAX_GROUP : MAX_OPEN_CHANNEL)) return fail('full', 'В группе нет мест');
            if (userGroups(meName).length >= MAX_GROUPS_PER_USER) return fail('limit', 'Слишком много групп');
            addMember(g, meName);
            notifyGroup(g);
          }
          return reply({ t: 'group', group: groupView(g, meName) });
        }
        case 'g.leave': {
          const g = findGroup(m);
          if (!g || !g.members.includes(meName)) return reply({ t: 'ok' });
          removeMember(g, meName);
          if (db.groups[g.id]) notifyGroup(g);
          return reply({ t: 'ok' });
        }
        case 'g.add': {
          const g = findGroup(m);
          const name = String(m.name || '').toLowerCase();
          if (!g || !g.members.includes(meName)) return fail('nogroup', 'Группа не найдена');
          const may = isGAdmin(g, meName) || (g.kind === 'group' && g.open);
          if (!may) return fail('forbidden', 'Добавлять участников могут только админы');
          if (!db.users[name] || !canSee(meName, name)) return fail('nouser', 'Пользователь не найден');
          if (g.members.includes(name)) return reply({ t: 'group', group: groupView(g, meName) });
          if (g.members.length >= (isE2E(g) ? MAX_GROUP : MAX_OPEN_CHANNEL)) return fail('full', 'В группе нет мест');
          addMember(g, name);
          notifyGroup(g);
          return reply({ t: 'group', group: groupView(g, meName) });
        }
        case 'g.kick': {
          const g = findGroup(m);
          const name = String(m.name || '').toLowerCase();
          if (!g || !isGAdmin(g, meName)) return fail('forbidden', 'Нет прав');
          if (name === g.owner) return fail('forbidden', 'Нельзя удалить создателя');
          if (g.admins.includes(name) && g.owner !== meName) return fail('forbidden', 'Админа может удалить только создатель');
          if (!g.members.includes(name)) return reply({ t: 'group', group: groupView(g, meName) });
          removeMember(g, name);
          for (const c of connsOf(name)) send(c, { t: 'g.gone', id: g.id, kicked: true });
          notifyGroup(g);
          return reply({ t: 'group', group: groupView(g, meName) });
        }
        case 'g.admin': {
          const g = findGroup(m);
          const name = String(m.name || '').toLowerCase();
          if (!g || g.owner !== meName) return fail('forbidden', 'Назначать админов может только создатель');
          if (!g.members.includes(name) || name === g.owner) return fail('nouser', 'Пользователь не найден');
          g.admins = g.admins.filter((x) => x !== name);
          if (m.on) g.admins.push(name);
          touchGroup(g.id);
          notifyGroup(g);
          return reply({ t: 'group', group: groupView(g, meName) });
        }
        case 'g.edit': {
          const g = findGroup(m);
          if (!g || !isGAdmin(g, meName)) return fail('forbidden', 'Нет прав');
          if (m.title !== undefined) { const t = cleanTitle(m.title); if (!t) return fail('title', 'Введите название'); g.title = t; }
          if (m.about !== undefined) g.about = cleanAbout(m.about);
          if (m.resetInvite) g.invite = randUrl(12);
          touchGroup(g.id);
          notifyGroup(g);
          return reply({ t: 'group', group: groupView(g, meName) });
        }
        case 'g.delete': {
          const g = findGroup(m);
          if (!g || g.owner !== meName) return fail('forbidden', 'Удалить может только создатель');
          const members = [...g.members];
          for (const n of members) { const u = db.users[n]; if (u?.groups) { u.groups = u.groups.filter((x) => x !== g.id); touch(n); } }
          delete db.groups[g.id];
          store.group(g.id);
          for (const n of members) for (const c of connsOf(n)) send(c, { t: 'g.gone', id: g.id });
          return reply({ t: 'ok' });
        }
        case 'g.keys': {
          const g = findGroup(m);
          if (!g || !g.members.includes(meName) || !isE2E(g)) return fail('nogroup', 'Группа не найдена');
          return reply({ t: 'keys', users: g.members.map(publicUser).filter(Boolean) });
        }
        case 'g.send': {
          // зашифрованная рассылка: box = { логин: { iv, ct } } — копия для каждого участника
          const g = findGroup(m);
          if (!g || !g.members.includes(meName) || !isE2E(g)) return fail('nogroup', 'Группа не найдена');
          if (g.kind === 'channel' && !isGAdmin(g, meName)) return fail('forbidden', 'Писать в канал могут только админы');
          if (me.muted) return fail('muted', 'Администратор запретил вам отправлять сообщения');
          if (typeof m.mid !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(m.mid)) return fail('id', 'id');
          if (!m.box || typeof m.box !== 'object') return fail('box', 'box');
          for (const [to, b] of Object.entries(m.box)) {
            if (to === meName || !g.members.includes(to) || !db.users[to] || db.users[to].banned) continue;
            if (!b || !isB64(b.iv, 24) || !isB64(b.ct, MAX_CT)) continue;
            const q = (db.queue[to] ||= []);
            if (q.length >= MAX_QUEUE || q.some((x) => x.id === m.mid && x.from === meName)) continue;
            const pkt = { id: m.mid, from: meName, to, g: g.id, iv: b.iv, ct: b.ct, rts: now };
            q.push(pkt);
            store.queueAdd(pkt);
            sendTo(to, { t: 'msg', ...pkt });
          }
          me.sent = (me.sent || 0) + 1;
          touch(meName);
          return reply({ t: 'sent', id: m.mid, rts: now });
        }
        case 'g.post': {
          // открытый канал: пост публичный и хранится на сервере
          const g = findGroup(m);
          if (!g || g.kind !== 'channel' || !g.open) return fail('nogroup', 'Канал не найден');
          if (!isGAdmin(g, meName)) return fail('forbidden', 'Писать в канал могут только админы');
          if (me.muted) return fail('muted', 'Администратор запретил вам отправлять сообщения');
          if (typeof m.mid !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(m.mid)) return fail('id', 'id');
          const text = String(m.text || '').slice(0, MAX_POST_LEN);
          const att = typeof m.att === 'string' && m.att.length <= 12000 ? m.att : '';
          if (!text.trim() && !att) return fail('text', 'Пустой пост');
          g.posts ||= [];
          if (!g.posts.some((p) => p.id === m.mid)) {
            const post = { id: m.mid, from: meName, text, ts: now };
            if (att) post.att = att;
            g.posts.push(post);
            if (g.posts.length > MAX_POSTS) g.posts.splice(0, g.posts.length - MAX_POSTS);
            touchGroup(g.id);
            for (const n of g.members) if (n !== meName) sendTo(n, { t: 'g.post', g: g.id, post });
          }
          me.sent = (me.sent || 0) + 1;
          touch(meName);
          return reply({ t: 'sent', id: m.mid, rts: now });
        }
        case 'g.history': {
          const g = findGroup(m);
          if (!g || g.kind !== 'channel' || !g.open) return fail('nogroup', 'Канал не найден');
          const after = Number(m.after) || 0;
          return reply({ t: 'posts', posts: (g.posts || []).filter((p) => p.ts > after).slice(-100) });
        }

        // ---------- аватарки-фото (публичные, как ник) ----------
        case 'photo.set': {
          // target: 'me' или id группы/канала (для админов)
          const data = m.data;
          if (!isB64(data, Math.ceil(MAX_PHOTO / 3) * 4 + 4) || !isImage(data)) return fail('photo', 'Фото должно быть JPEG, PNG или WebP до 64 КБ');
          const ver = now;
          if (m.target === 'me') {
            await store.blobPut('ph:u:' + meName, data);
            me.photo = ver; me.avatar = 'ph-' + ver; touch(meName);
            return reply({ t: 'me', me: selfUser(meName) });
          }
          const g = findGroup({ id: m.target });
          if (!g || !isGAdmin(g, meName)) return fail('forbidden', 'Менять фото могут только админы');
          await store.blobPut('ph:g:' + g.id, data);
          g.photo = ver; touchGroup(g.id); notifyGroup(g);
          return reply({ t: 'group', group: groupView(g, meName) });
        }
        case 'photo.del': {
          if (m.target === 'me') {
            if (me.photo) { store.blobDel(['ph:u:' + meName]); delete me.photo; if (me.avatar?.startsWith('ph-')) me.avatar = ''; touch(meName); }
            return reply({ t: 'me', me: selfUser(meName) });
          }
          const g = findGroup({ id: m.target });
          if (!g || !isGAdmin(g, meName)) return fail('forbidden', 'Нет прав');
          if (g.photo) { store.blobDel(['ph:g:' + g.id]); delete g.photo; touchGroup(g.id); notifyGroup(g); }
          return reply({ t: 'group', group: groupView(g, meName) });
        }
        case 'photo.get': {
          const key = String(m.key || '');
          let ok = false;
          if (key.startsWith('u:')) ok = canSee(meName, key.slice(2)) && !!db.users[key.slice(2)]?.photo;
          else if (key.startsWith('g:')) { const g = db.groups[key.slice(2)]; ok = !!g?.photo && (g.open || g.members.includes(meName)); }
          if (!ok) return fail('nophoto', 'Фото нет');
          const data = await store.blobGet('ph:' + key);
          if (!data) return fail('nophoto', 'Фото нет');
          return reply({ t: 'photo', data });
        }

        // ---------- зашифрованные файлы ----------
        case 'blob.new': {
          const size = Number(m.size), n = Number(m.n);
          if (!Number.isInteger(size) || size <= 0 || size > MAX_FILE) return fail('size', 'Файл больше 25 МБ');
          if (!Number.isInteger(n) || n < 1 || n > MAX_CHUNKS || n !== Math.max(1, Math.ceil(size / CHUNK))) return fail('n', 'n');
          if (me.muted) return fail('muted', 'Администратор запретил вам отправлять сообщения');
          const used = Object.values(db.blobs).filter((b) => b.owner === meName).reduce((a, b) => a + b.size, 0);
          if (used + size > USER_QUOTA) return fail('quota', 'Слишком много файлов за последние 30 дней');
          const id = randUrl(18);
          db.blobs[id] = { owner: meName, size, n, created: now, got: 0 };
          store.blobMeta(id);
          return reply({ t: 'blob', id });
        }
        case 'blob.put': {
          const b = BLOB_ID_RE.test(m.id || '') && db.blobs[m.id];
          if (!b || b.owner !== meName) return fail('noblob', 'Файл не найден');
          const i = Number(m.i);
          if (!Number.isInteger(i) || i < 0 || i >= b.n) return fail('i', 'i');
          if (!isB64(m.data, Math.ceil((CHUNK + 64) / 3) * 4)) return fail('data', 'data');
          await store.blobPut(`b:${m.id}:${i}`, m.data);
          b.got = Math.max(b.got, i + 1);
          if (b.got === b.n || i === 0) store.blobMeta(m.id);
          return reply({ t: 'ok' });
        }
        case 'blob.get': {
          // id — 144 случайных бита: знает его только тот, кому прислали сообщение
          const b = BLOB_ID_RE.test(m.id || '') && db.blobs[m.id];
          const i = Number(m.i);
          if (!b || !Number.isInteger(i) || i < 0 || i >= b.n) return fail('noblob', 'Файл больше недоступен');
          const data = await store.blobGet(`b:${m.id}:${i}`);
          if (!data) return fail('noblob', 'Файл больше недоступен');
          return reply({ t: 'chunk', data });
        }

        // ---------- звонки ----------
        // Сигналы WebRTC (offer/answer) зашифрованы ключом пары, сервер их только
        // передаёт и не хранит. Сам звонок идёт напрямую между устройствами
        // (DTLS-SRTP); отпечатки ключей DTLS внутри зашифрованного сигнала.
        case 'call': {
          const to = String(m.to || '').toLowerCase();
          if (!db.users[to] || db.users[to].banned || !canSee(meName, to)) return fail('nouser', 'Пользователь не найден');
          if (!isB64(m.iv, 24) || !isB64(m.ct, MAX_CT)) return fail('ct', 'ct');
          if (typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(m.id)) return fail('id', 'id');
          if (!isOnline(to)) return fail('offline', 'Собеседник не в сети');
          sendTo(to, { t: 'call', from: meName, id: m.id, iv: m.iv, ct: m.ct });
          return reply({ t: 'ok' });
        }

        // ---------- администрирование ----------
        // Админ управляет доступом, но НЕ может читать переписку:
        // сообщения зашифрованы ключами пользователей.
        case 'admin.list': {
          if (!isAdmin(meName)) return fail('forbidden', 'Нет прав');
          const q = String(m.q || '').toLowerCase();
          const all = Object.entries(db.users).filter(([n]) => n.includes(q));
          const onlineNow = new Set(conns().map((x) => x.data.user).filter(Boolean));
          const users = all
            .sort((a, b) => (b[1].lastSeen || b[1].created) - (a[1].lastSeen || a[1].created))
            .slice(0, 200)
            .map(([name, u]) => ({
              name, avatar: u.avatar || '', created: u.created, lastSeen: u.lastSeen || 0,
              online: onlineNow.has(name), banned: !!u.banned, banReason: u.banReason || '', muted: !!u.muted,
              admin: isAdmin(name), sent: u.sent || 0, queued: (db.queue[name] || []).length,
              discoverable: u.discoverable !== false, referrals: (u.referrals || []).length, invitedBy: u.invitedBy || '',
            }));
          const stats = {
            users: Object.keys(db.users).length, online: onlineNow.size,
            banned: Object.values(db.users).filter((u) => u.banned).length,
            queued: Object.values(db.queue).reduce((s, x) => s + x.length, 0),
            groups: Object.keys(db.groups).length,
            files: Object.keys(db.blobs).length,
          };
          return reply({ t: 'admin.users', users, stats, total: all.length });
        }
        case 'admin.set': {
          if (!isAdmin(meName)) return fail('forbidden', 'Нет прав');
          const name = String(m.name || '').toLowerCase();
          const u = db.users[name];
          if (!u) return fail('nouser', 'Пользователь не найден');
          if (isAdmin(name)) return fail('forbidden', 'Нельзя ограничить администратора');
          if (typeof m.banned === 'boolean') {
            u.banned = m.banned;
            u.banReason = m.banned ? String(m.reason || '').slice(0, 200) : '';
          }
          if (typeof m.muted === 'boolean') u.muted = m.muted;
          touch(name);
          if (m.banned === true) kick(name, bannedMsg(u));
          if (typeof m.muted === 'boolean') for (const x of connsOf(name)) send(x, { t: 'me', me: selfUser(name) });
          log.log(`[admin] ${meName}: ${name} banned=${!!u.banned} muted=${!!u.muted}`);
          return reply({ t: 'ok' });
        }
      }
    } catch (e) {
      log.error(e);
      fail('server', 'Ошибка сервера');
    }
  }

  // удаляем недоставленное старше 30 дней
  function prune() {
    const now = Date.now();
    for (const [id, b] of Object.entries(db.blobs)) {
      // недогруженные — через сутки, остальные — через 30 дней
      if (now - b.created < (b.got < b.n ? 864e5 : BLOB_TTL)) continue;
      store.blobDel(Array.from({ length: b.n }, (_, i) => `b:${id}:${i}`));
      delete db.blobs[id];
      store.blobMeta(id);
    }
    for (const [name, q] of Object.entries(db.queue)) {
      const old = q.filter((x) => now - x.rts >= QUEUE_TTL);
      if (!old.length) continue;
      db.queue[name] = q.filter((x) => now - x.rts < QUEUE_TTL);
      if (!db.queue[name].length) delete db.queue[name];
      store.queueDel(old);
    }
  }

  return { onOpen, onMessage, onClose, prune };
}
