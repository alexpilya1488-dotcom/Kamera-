// Тест: поиск, приватность, ссылки-приглашения, статус «в сети», администрирование.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startServer } from './server.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

const PASS = 'correct horse battery';
const shots = process.env.SHOTS;

const srv = await startServer({ admins: 'boss' });
const URL = srv.url;
const fail = async (msg) => { console.error('FAIL:', msg); await srv.stop(); process.exit(1); };
const browser = await chromium.launch();

async function user(name, { vp = { width: 1100, height: 720 }, url = URL } = {}) {
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1 });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => fail(`${name}: ${e.message}`));
  await p.goto(url);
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
const openSettings = (p) => p.click('#me-btn');
const closeSettings = (p) => p.click('#dlg-settings button[value=ok]');

try {
  const alice = await user('alice');
  const bob = await user('bob');

  // 1. Поиск с подсказками
  await alice.click('#add-btn');
  await alice.fill('#add-name', 'bo');
  await alice.waitForSelector('.suggest-item:has-text("bob")');
  await alice.click('.suggest-item:has-text("bob")');
  await alice.waitForSelector('#chat-view:not([hidden])');

  // 2. Статус «в сети»
  await alice.waitForSelector('#peer-status.online:text("в сети")');
  await bob.close();
  await alice.waitForSelector('#peer-status:text("был(а)")');

  // 3. Скрытие из поиска: carol не находит dave ни в поиске, ни по точному логину
  const dave = await user('dave');
  await openSettings(dave);
  await dave.click('#priv-discoverable');
  await dave.click('#priv-lastseen');
  await dave.waitForTimeout(300);
  if (shots) await dave.screenshot({ path: path.join(shots, 'privacy.png') });
  await closeSettings(dave);

  const carol = await user('carol');
  await carol.click('#add-btn');
  await carol.fill('#add-name', 'da');
  await carol.waitForTimeout(700);
  if (await carol.locator('.suggest-item').count()) fail('скрытый пользователь виден в поиске');
  await carol.fill('#add-name', 'dave');
  await carol.click('#add-ok');
  await carol.waitForSelector('#add-error:text("не найден")');
  await carol.click('#dlg-add button[value=cancel]');

  // 4. Ссылка-приглашение работает даже для скрытого
  await dave.click('#add-btn');
  await dave.click('#myqr-btn');
  await dave.waitForSelector('#myqr svg');
  const link = (await dave.textContent('#mylink')).trim();
  if (!/#invite=.+&k=/.test(link)) fail('нет ссылки-приглашения: ' + link);
  if (shots) await dave.screenshot({ path: path.join(shots, 'myqr.png') });
  await dave.click('#dlg-myqr button[value=ok]');
  await dave.click('#dlg-add button[value=cancel]');

  await carol.click('#add-btn');
  await carol.fill('#add-name', link);
  await carol.click('#add-ok');
  await carol.waitForSelector('#peer-name:text("dave")');
  // dave скрыл время — carol не видит его статус
  await carol.waitForTimeout(400);
  if (/в сети|был/.test(await carol.textContent('#peer-status'))) fail('видно скрытое время в сети');
  await carol.fill('#input', 'Привет по ссылке');
  await carol.click('.send');
  await dave.waitForSelector('.chat-item:has-text("carol")');
  await dave.click('.chat-item:has-text("carol")');
  await dave.waitForSelector('.msg.in >> text=Привет по ссылке');
  // теперь carol может найти dave по логину (они уже переписывались), но не в подсказках
  // открытие ссылки в браузере незалогиненным: приглашение сохраняется до входа
  const erin = await user('erin', { url: link });
  await erin.waitForSelector('#peer-name:text("dave")');

  // 4б. Награда за друзей: carol и erin пришли по ссылке dave — у dave 2 из 3, матрёшка закрыта
  await openSettings(dave);
  await dave.waitForSelector('.pick.locked .pick-lock:text("2/3")');
  if (shots) await dave.screenshot({ path: path.join(shots, 'avatars.png') });
  await dave.click('.pick.locked');
  await dave.waitForSelector('#toast:text("пригласите 3")');
  const frank = await user('frank', { url: link });
  await frank.waitForSelector('#peer-name:text("dave")');
  await dave.waitForSelector('.pick:not(.locked) img[src$="matreshka.webp"]');
  await dave.click('.pick:has(img[src$="matreshka.webp"])');
  await dave.waitForSelector('.pick.on img[src$="matreshka.webp"]');
  await closeSettings(dave);
  // 5. Администратор
  const boss = await user('boss');
  await openSettings(boss);
  await boss.waitForSelector('#admin-row:not([hidden])');
  await boss.click('#admin-btn');
  await boss.waitForSelector('.admin-user:has-text("carol")');
  if (shots) await boss.screenshot({ path: path.join(shots, 'admin.png') });

  // запрет писать
  await boss.click('.admin-user:has-text("carol") button:text("Запретить писать")');
  await boss.waitForSelector('.admin-user:has-text("carol") .tag.warn');
  await carol.fill('#input', 'это не должно уйти');
  await carol.click('.send');
  await carol.waitForSelector('.msg.out .st[data-s="failed"]');
  await carol.waitForSelector('#toast:text("запретил")');
  await boss.click('.admin-user:has-text("carol") button:text("Разрешить писать")');
  await boss.waitForSelector('.admin-user:has-text("carol"):not(:has(.tag.warn))');

  // блокировка: carol выкидывает, войти нельзя
  boss.once('dialog', (d) => d.accept('спам'));
  await boss.click('.admin-user:has-text("carol") button:text("Заблокировать")');
  await carol.waitForSelector('#setup-error:text("заблокирован")');
  await carol.reload();
  await carol.waitForSelector('#setup-error:text("заблокирован")');
  // нельзя написать заблокированному
  await dave.fill('#input', 'ты тут?');
  await dave.click('.send');
  await dave.waitForSelector('.msg.out:last-child .st[data-s="failed"]');
  // возвращаем доступ
  await boss.click('.admin-user:has-text("carol") button:text("Вернуть доступ")');
  await carol.reload();
  await carol.waitForSelector('#conn[data-s="on"]');

  // обычный пользователь не может админить
  const r = await alice.evaluate(() => new Promise((res) => {
    const ws = new WebSocket(location.origin.replace('http', 'ws') + '/ws');
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'admin.list', rid: 1 })); else res(m); };
  }));
  if (r.t !== 'error') fail('admin.list доступен без прав');

  // На сервере нет паролей и текста сообщений
  await new Promise((r2) => setTimeout(r2, 400));
  const db = srv.dump().toString('utf8');
  for (const s of [PASS, 'Привет по ссылке', 'не должно уйти']) if (db.includes(s)) fail('на сервере открытые данные: ' + s);

  console.log('OK: поиск, статус в сети, скрытие из поиска и времени, приглашения, админ: запрет писать, блокировка, возврат доступа');
} catch (e) {
  fail(e.stack || e.message);
} finally {
  await browser.close();
  await srv.stop();
  process.exit(process.exitCode || 0);
}
