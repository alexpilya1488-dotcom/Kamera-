// Тест: свои аватарки (у себя и у группы), фото, файлы, рисунок, голосовые, удаление чатов.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { startServer } from './server.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

const PASS = 'correct horse battery';
const shots = process.env.SHOTS;
const srv = await startServer({ admins: 'boss' });
const URL = srv.url;
const fail = async (msg) => { console.error('FAIL:', msg); await srv.stop(); process.exit(1); };
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });

// тестовые файлы
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mtr-media-'));
function png(w, h, rgb) { // простая PNG без зависимостей
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = rgb[0] ^ (x & 32 ? 80 : 0); raw[o + 1] = rgb[1]; raw[o + 2] = rgb[2] ^ (y & 32 ? 80 : 0); }
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const avatarPng = path.join(tmp, 'me.png'); fs.writeFileSync(avatarPng, png(300, 300, [200, 60, 90]));
const groupPng = path.join(tmp, 'group.png'); fs.writeFileSync(groupPng, png(200, 200, [40, 160, 90]));
const photo = path.join(tmp, 'photo.png'); fs.writeFileSync(photo, png(640, 480, [30, 90, 200]));
const SECRET_FILE = 'секретное содержимое файла 7f3k';
const bigFile = path.join(tmp, 'report.bin');
const bigData = Buffer.concat([Buffer.from(SECRET_FILE), crypto.randomBytes(200 * 1024)]); // несколько кусков
fs.writeFileSync(bigFile, bigData);

async function user(name) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: shots ? 2 : 1, permissions: ['microphone', 'camera'], acceptDownloads: true });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => fail(`${name}: ${e.message}`));
  await p.goto(URL);
  await p.click('.tab[data-mode=register]');
  await p.fill('#setup-name', name);
  await p.fill('#setup-pass', PASS);
  await p.fill('#setup-pass2', PASS);
  await p.click('#setup-submit');
  await p.waitForSelector('#dlg-pin-offer[open]');
  await p.click('#dlg-pin-offer button[value=no]');
  await p.waitForSelector('#conn[data-s="on"]');
  return p;
}
async function openWith(p, name) {
  await p.click('#tab-chats');
  await p.click('#add-btn');
  await p.fill('#add-name', name);
  await p.click('#add-ok');
  await p.waitForSelector(`#peer-name:text("${name}")`);
}
async function choose(p, clickSel, file) {
  const [fc] = await Promise.all([p.waitForEvent('filechooser'), p.click(clickSel)]);
  await fc.setFiles(file);
}

try {
  const alice = await user('alice');
  const bob = await user('bob');

  // 1. своя аватарка
  await alice.click('#tab-settings');
  await choose(alice, '#avatar-upload', avatarPng);
  await alice.waitForSelector('#toast:text("Фото обновлено")');
  await alice.waitForSelector('#me-avatar img[src^="data:image"]');
  await openWith(alice, 'bob');
  await alice.fill('#input', 'Привет, Боб');
  await alice.click('#send-btn');
  await openWith(bob, 'alice');
  await bob.waitForSelector('#peer-avatar img[src^="data:image"]');

  // 2. фото
  await alice.click('#attach-btn');
  await choose(alice, '#att-photo', photo);
  await bob.waitForSelector('.msg.in .att-img img:not(.blur)[src^="blob:"]', { timeout: 20000 });

  // 3. файл из нескольких кусков: целостность после расшифровки
  await alice.click('#attach-btn');
  await choose(alice, '#att-file', bigFile);
  await bob.waitForSelector('.msg.in .att-file:has-text("report.bin")', { timeout: 20000 });
  const [dl] = await Promise.all([bob.waitForEvent('download'), bob.click('.msg.in .att-file:has-text("report.bin")')]);
  const got = fs.readFileSync(await dl.path());
  if (!got.equals(bigData)) fail('файл повреждён при передаче');

  // 4. рисунок
  await alice.click('#attach-btn');
  await alice.click('#att-draw');
  await alice.waitForSelector('#dlg-draw[open]');
  const box = await alice.locator('#draw-canvas').boundingBox();
  await alice.mouse.move(box.x + 40, box.y + 40); await alice.mouse.down();
  for (let i = 1; i <= 12; i++) await alice.mouse.move(box.x + 40 + i * 18, box.y + 40 + Math.sin(i) * 40 + i * 10);
  await alice.mouse.up();
  await alice.click('.swatch-dot >> nth=2');
  await alice.mouse.move(box.x + 60, box.y + 200); await alice.mouse.down(); await alice.mouse.move(box.x + 240, box.y + 260); await alice.mouse.up();
  if (shots) await alice.screenshot({ path: path.join(shots, 'draw.png') });
  await alice.click('#draw-send');
  await bob.waitForSelector('.msg.in .att-img.draw img:not(.blur)', { timeout: 20000 });

  // 5. голосовое
  await alice.click('#mic-btn');
  await alice.waitForSelector('#rec-bar:not([hidden])');
  await alice.waitForTimeout(1800);
  await alice.click('#rec-send');
  await bob.waitForSelector('.msg.in .att-voice', { timeout: 20000 });
  await bob.click('.msg.in .att-voice .vplay');
  await bob.waitForSelector('.msg.in .att-voice .vplay use[href="#i-pause"]', { timeout: 10000 });
  if (shots) await bob.screenshot({ path: path.join(shots, 'media.png') });
  await bob.waitForSelector('.chat-item:has-text("Голосовое сообщение")');

  // 6. аватарка группы
  await alice.click('#add-btn');
  await alice.click('#new-group-btn');
  await alice.fill('#gnew-name', 'Фотоклуб');
  await alice.click('#gnew-ok');
  await alice.waitForSelector('#peer-name:text("Фотоклуб")');
  await alice.click('#info-btn');
  await choose(alice, '#ginfo-photo', groupPng);
  await alice.waitForSelector('#toast:text("Фото группы")');
  await alice.waitForSelector('#ginfo-avatar img[src^="data:image"]');
  await alice.fill('#ginfo-add', 'bob');
  await alice.click('#ginfo-add-btn');
  await alice.click('#dlg-ginfo button[value=ok]');
  await alice.click('#attach-btn');
  await choose(alice, '#att-photo', photo);
  await bob.waitForSelector('.chat-item[data-name^="g:"] .avatar img[src^="data:image"]', { timeout: 20000 });

  // 7. удаление чата у обоих
  await alice.click('.chat-item:has-text("bob")');
  await alice.click('#menu-btn');
  await alice.click('#menu-delete');
  await alice.check('#delete-both');
  await alice.click('#dlg-delete button[value=ok]');
  await alice.waitForSelector('.chat-item:has-text("bob")', { state: 'detached' });
  await bob.waitForSelector('#toast:text("удалил(а) переписку")');
  await bob.waitForSelector('.chat-item[data-name="alice"]', { state: 'detached' });
  // удаление группы из списка (выход)
  await bob.click('.chat-item:has-text("Фотоклуб")', { button: 'right' });
  await bob.click('#dlg-delete button[value=ok]');
  await bob.waitForSelector('.chat-item:has-text("Фотоклуб")', { state: 'detached' });

  // на сервере нет открытого содержимого файла, но зашифрованные куски есть
  await new Promise((r) => setTimeout(r, 400));
  for (const s of [SECRET_FILE, 'Привет, Боб']) if (srv.has(s)) fail('на сервере открытые данные: ' + s);

  console.log('OK: свои аватарки (профиль и группа), фото, файл 200 КБ без искажений, рисунок, голосовое, удаление чата у обоих и выход из группы');
} catch (e) {
  fail(e.stack || e.message);
} finally {
  await browser.close();
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
}
