// Сквозное шифрование на WebCrypto (встроено в браузер и Android WebView).
//
// У каждого пользователя две пары ключей P-256:
//   ECDH  — для согласования общего секрета с собеседником;
//   ECDSA — для входа на сервер (подпись случайного nonce).
// На устройстве приватные ключи хранятся НЕизвлекаемыми (IndexedDB), а на
// сервере лежит только их копия, зашифрованная ключом из пароля.
//
// Ключ чата = HKDF-SHA256(ECDH(мой_приватный, его_публичный),
//                         salt = SHA-256("matreshka/v1"), info = "chat|a|b")
// Сообщение = AES-256-GCM(ключ чата, случайный 96-битный IV,
//                         AAD = "from|to|id") — подмена отправителя,
//                         получателя или id ломает расшифровку.

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = globalThis.crypto.subtle;

export const b64 = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function randomId() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return b64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Ключи создаются извлекаемыми только на миг — чтобы зашифровать резервную
// копию паролем. На устройстве хранятся уже НЕизвлекаемые копии.
export async function generateIdentity() {
  const ecdh = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const sign = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return {
    ecdhPub: b64(await subtle.exportKey('spki', ecdh.publicKey)),
    signPub: b64(await subtle.exportKey('spki', sign.publicKey)),
    ecdhPriv: b64(await subtle.exportKey('pkcs8', ecdh.privateKey)),
    signPriv: b64(await subtle.exportKey('pkcs8', sign.privateKey)),
  };
}

// Превращает экспортированные ключи в неизвлекаемые CryptoKey для хранения.
export async function importIdentity(raw) {
  const ecdhPriv = await subtle.importKey('pkcs8', unb64(raw.ecdhPriv), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const signPriv = await subtle.importKey('pkcs8', unb64(raw.signPriv), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return { ecdh: { privateKey: ecdhPriv }, sign: { privateKey: signPriv } };
}

// ---- пароль ----
// PBKDF2-SHA256 (600 000 итераций) -> мастер-ключ -> HKDF на два независимых ключа:
//   auth — отправляется серверу для входа (сервер хранит только его хэш);
//   enc  — шифрует резервную копию ключей и НИКОГДА не покидает устройство.
// Зная auth, нельзя вычислить enc, поэтому сервер не может прочитать копию.
export const PBKDF2_ITER = 600000;

export function randomSalt() { return b64(crypto.getRandomValues(new Uint8Array(16))); }

export async function passwordKeys(password, saltB64, iter = PBKDF2_ITER) {
  const base = await subtle.importKey('raw', enc.encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const master = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(saltB64), iterations: iter }, base, 256);
  const hk = await subtle.importKey('raw', master, 'HKDF', false, ['deriveBits', 'deriveKey']);
  const info = (s) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(s) });
  const auth = b64(await subtle.deriveBits(info('matreshka/auth'), hk, 256));
  const encKey = await subtle.deriveKey(info('matreshka/backup'), hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { auth, encKey };
}

export async function sealBackup(encKey, name, raw) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('backup|' + name) }, encKey,
    enc.encode(JSON.stringify({ v: 1, ecdhPriv: raw.ecdhPriv, signPriv: raw.signPriv })));
  return { iv: b64(iv), ct: b64(ct) };
}

export async function openBackup(encKey, name, { iv, ct }) {
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode('backup|' + name) }, encKey, unb64(ct));
  return JSON.parse(dec.decode(pt));
}

// ---- пин-код (локальная блокировка приложения) ----
export async function pinHash(pin, saltB64) {
  const base = await subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  return b64(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(saltB64), iterations: 200000 }, base, 256));
}

// Подписать nonce можно и «сырыми» (ещё не импортированными) ключами.
export async function signNonceRaw(raw, nonce) {
  const k = await subtle.importKey('pkcs8', unb64(raw.signPriv), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return b64(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, enc.encode(nonce)));
}

export async function signNonce(identity, nonce) {
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, identity.sign.privateKey, enc.encode(nonce));
  return b64(sig);
}

const keyCache = new Map();
export async function chatKey(identity, myName, peerName, peerEcdhPub) {
  const cacheId = peerName + '|' + peerEcdhPub;
  if (keyCache.has(cacheId)) return keyCache.get(cacheId);
  const peerKey = await subtle.importKey('spki', unb64(peerEcdhPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: peerKey }, identity.ecdh.privateKey, 256);
  const hk = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const [a, b] = [myName, peerName].sort();
  const key = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: await subtle.digest('SHA-256', enc.encode('matreshka/v1')), info: enc.encode(`chat|${a}|${b}`) },
    hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  keyCache.set(cacheId, key);
  return key;
}

export async function encryptMessage(key, { from, to, id }, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(`${from}|${to}|${id}`) },
    key, enc.encode(JSON.stringify(payload)));
  return { iv: b64(iv), ct: b64(ct) };
}

export async function decryptMessage(key, { from, to, id, iv, ct }) {
  const pt = await subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode(`${from}|${to}|${id}`) },
    key, unb64(ct));
  return JSON.parse(dec.decode(pt));
}

// «Отпечаток» пары: одинаковый у обоих собеседников. Если цифры совпадают —
// сервер не подменил ключи (нет атаки «человек посередине»).
export async function safetyNumber(me, peer) {
  const part = (u) => `${u.name}:${u.ecdh}:${u.sign}`;
  const [x, y] = [part(me), part(peer)].sort();
  let h = enc.encode(`${x}|${y}`);
  for (let i = 0; i < 1024; i++) h = new Uint8Array(await subtle.digest('SHA-256', h));
  const groups = [];
  for (let i = 0; i < 30; i += 5) {
    const n = ((h[i] << 24) | (h[i + 1] << 16) | (h[i + 2] << 8) | h[i + 3]) >>> 0;
    groups.push(String(n % 100000).padStart(5, '0'));
  }
  return groups; // 6 групп по 5 цифр
}

// Короткий отпечаток ключей пользователя для ссылки-приглашения / QR.
export async function keyFingerprint(u) {
  const h = new Uint8Array(await subtle.digest('SHA-256', enc.encode(`${u.name}:${u.ecdh}:${u.sign}`)));
  return b64(h.subarray(0, 12)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
