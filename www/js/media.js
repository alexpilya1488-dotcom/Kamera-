// Вложения: фото, файлы, голосовые, рисунки.
//
// Файл шифруется на устройстве новым случайным ключом AES-256-GCM (каждый кусок —
// со своим iv), шифротекст загружается на сервер кусками по 64 КБ. Ключ и id файла
// уходят получателям внутри обычного зашифрованного сообщения.

import { b64, unb64 } from './crypto.js';
import { files } from './store.js';

export const CHUNK = 64 * 1024;
export const MAX_FILE = 25 * 1024 * 1024;
const subtle = crypto.subtle;

async function newKey() {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  return { raw: b64(raw), key: await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']) };
}
const importKey = (rawB64) => subtle.importKey('raw', unb64(rawB64), 'AES-GCM', false, ['decrypt']);

// загрузка: возвращает описание вложения (без имени/типа — их добавляет вызывающий)
export async function upload(net, blob, onProgress) {
  if (blob.size > MAX_FILE) throw new Error('Файл больше 25 МБ');
  const size = blob.size;
  const n = Math.max(1, Math.ceil(size / CHUNK));
  const { raw, key } = await newKey();
  const { id } = await net.request({ t: 'blob.new', size, n });
  for (let i = 0; i < n; i++) {
    const part = new Uint8Array(await blob.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer());
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`${id}|${i}`) }, key, part));
    const buf = new Uint8Array(12 + ct.length);
    buf.set(iv); buf.set(ct, 12);
    await withRetry(() => net.request({ t: 'blob.put', id, i, data: b64(buf) }, 30000));
    onProgress?.((i + 1) / n);
  }
  await files.put(id, blob); // у отправителя файл уже есть
  return { blob: id, key: raw, n, size };
}

const inflight = new Map();
// скачивание с проверкой целостности (AES-GCM) и кэшем на устройстве
export function download(net, att, onProgress) {
  if (inflight.has(att.blob)) return inflight.get(att.blob);
  const p = (async () => {
    const cached = await files.get(att.blob);
    if (cached) return cached;
    const key = await importKey(att.key);
    const parts = [];
    for (let i = 0; i < att.n; i++) {
      const { data } = await withRetry(() => net.request({ t: 'blob.get', id: att.blob, i }, 30000));
      const buf = unb64(data);
      parts.push(await subtle.decrypt({ name: 'AES-GCM', iv: buf.subarray(0, 12), additionalData: new TextEncoder().encode(`${att.blob}|${i}`) }, key, buf.subarray(12)));
      onProgress?.((i + 1) / att.n);
    }
    const blob = new Blob(parts, { type: safeMime(att.mime) });
    await files.put(att.blob, blob);
    return blob;
  })();
  inflight.set(att.blob, p);
  p.finally(() => inflight.delete(att.blob));
  return p;
}

async function withRetry(fn, tries = 3) {
  for (let k = 0; ; k++) {
    try { return await fn(); }
    catch (e) {
      if (k >= tries - 1 || (e.code && e.code !== 'rate')) throw e;
      await new Promise((r) => setTimeout(r, 800 * (k + 1)));
    }
  }
}

// тип файла от собеседника не доверяем: html/svg и подобное открываем как «просто файл»
const SAFE = /^(image\/(jpeg|png|webp|gif)|audio\/(webm|ogg|mp4|mpeg|aac|wav)|video\/(mp4|webm)|application\/pdf|text\/plain)(;.*)?$/;
export const safeMime = (m) => (SAFE.test(String(m || '')) ? String(m) : 'application/octet-stream');

// проверка описания вложения из чужого сообщения
export function validAtt(a) {
  return a && typeof a === 'object'
    && /^[A-Za-z0-9_-]{16,32}$/.test(a.blob) && typeof a.key === 'string' && a.key.length === 44
    && Number.isInteger(a.n) && a.n >= 1 && a.n <= 500 && Number.isInteger(a.size) && a.size > 0 && a.size <= MAX_FILE
    && ['image', 'voice', 'file'].includes(a.kind)
    && (a.thumb === undefined || (typeof a.thumb === 'string' && a.thumb.length < 12000 && /^data:image\/(jpeg|webp|png);base64,/.test(a.thumb)));
}

// ---------- изображения ----------
function loadImage(blob) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Не удалось открыть картинку')); };
    img.src = url;
  });
}
const toBlob = (cv, type, q) => new Promise((res) => cv.toBlob(res, type, q));

// сжать фото перед отправкой: длинная сторона до max пикселей
export async function prepareImage(file, max = 1600) {
  const img = await loadImage(file);
  const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k);
  const cv = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  const blob = (file.type === 'image/gif' && file.size < 4e6) ? file : await toBlob(cv, 'image/jpeg', 0.85);
  return { blob, w, h, thumb: thumbOf(cv) };
}
// крошечное размытое превью прямо в сообщении — видно сразу, до загрузки
export function thumbOf(cv) {
  const k = 40 / Math.max(cv.width, cv.height);
  const t = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(cv.width * k)), height: Math.max(1, Math.round(cv.height * k)) });
  t.getContext('2d').drawImage(cv, 0, 0, t.width, t.height);
  return t.toDataURL('image/jpeg', 0.5);
}
// аватарка: квадрат 256×256
export async function avatarFrom(file) {
  const img = await loadImage(file);
  const s = Math.min(img.naturalWidth, img.naturalHeight);
  const cv = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
  cv.getContext('2d').drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, 256, 256);
  for (const q of [0.85, 0.7, 0.5]) {
    const blob = await toBlob(cv, 'image/jpeg', q);
    if (blob.size <= 60 * 1024) return b64(new Uint8Array(await blob.arrayBuffer()));
  }
  throw new Error('Не удалось сжать фото');
}

// ---------- голосовые ----------
export class VoiceRecorder {
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const type = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm'].find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
    this.rec = new MediaRecorder(this.stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined);
    this.parts = [];
    this.rec.ondataavailable = (e) => { if (e.data.size) this.parts.push(e.data); };
    this.started = Date.now();
    this.rec.start(250);
  }
  get seconds() { return this.started ? (Date.now() - this.started) / 1000 : 0; }
  stop() {
    return new Promise((res) => {
      const dur = this.seconds;
      this.rec.onstop = () => {
        this.stream.getTracks().forEach((t) => t.stop());
        res({ blob: new Blob(this.parts, { type: (this.rec.mimeType || 'audio/webm').split(';')[0] }), dur });
      };
      this.rec.stop();
    });
  }
  cancel() {
    try { this.rec.onstop = null; this.rec.stop(); } catch { /* уже остановлен */ }
    this.stream?.getTracks().forEach((t) => t.stop());
  }
}

export const fmtSize = (n) => (n < 1024 ? `${n} Б` : n < 1048576 ? `${(n / 1024).toFixed(0)} КБ` : `${(n / 1048576).toFixed(1)} МБ`);
export const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
