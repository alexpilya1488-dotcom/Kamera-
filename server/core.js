// Матрёшка — ядро сервера-ретранслятора (общее для Cloudflare и Node).
//
// Сервер НЕ видит текст сообщений: он хранит публичные ключи пользователей,
// зашифрованную паролем копию их приватных ключей и пересылает зашифрованные
// пакеты (iv + шифротекст).
//
// Ядро не знает, где оно запущено. Ему передают:
//   db         — состояние { users, queue, meta } (уже загруженное из хранилища);
//   store      — куда сохранять изменения: user(name), queueAdd(pkt), queueDel(pkts), meta();
//   transport  — all(): список соединений; у соединения: data (объект состояния),
//                persist() (сохранить data), send(string), close().
//   admins     — Set логинов администраторов.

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

export function createHub({ db, store, transport, admins = new Set(), log = console }) {
  db.users ||= {}; db.queue ||= {}; db.meta ||= {};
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
      referrals: (u.referrals || []).length,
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

  const canSee = (viewer, target) => {
    const u = db.users[target];
    if (!u || u.banned) return false;
    return viewer === target || u.discoverable !== false || (u.allow || []).includes(viewer) || isAdmin(viewer);
  };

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
    send(c, { t: 'ready', me: selfUser(name) });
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
    if (!r || now - r.at > 10e3) { r = { n: 0, at: now }; rate.set(c, r); }
    if (++r.n > 60) return send(c, { t: 'error', code: 'rate', msg: 'Слишком часто' });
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
