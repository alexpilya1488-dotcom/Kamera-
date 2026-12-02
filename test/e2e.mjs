// Сквозной тест: два пользователя в разных браузерах переписываются,
// а на сервере не должно оказаться ни одного байта открытого текста.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const PORT = 18080 + Math.floor(Math.random() * 1000);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'matreshka-'));
const URL = `http://localhost:${PORT}/`;
const PASS = 'correct horse battery';
const SECRET = 'Секретное сообщение ' + Math.random().toString(36).slice(2);

const srv = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, PORT, DATA_DIR: DATA, DATABASE_URL: '' }, stdio: 'inherit' });
const fail = (msg) => { console.error('FAIL:', msg); srv.kill(); process.exit(1); };
await new Promise((r) => setTimeout(r, 600));

const browser = await chromium.launch();
const shots = process.env.SHOTS;
try {
  const mk = async (name) => {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 720 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => fail(`${name}: ${e.message}`));
    await page.goto(URL);
    await page.click('.tab[data-mode=register]');
    await page.fill('#setup-name', name);
    await page.fill('#setup-pass', PASS);
    await page.fill('#setup-pass2', PASS);
    await page.click('#setup-submit');
    await page.waitForSelector('#main:not([hidden])');
    await page.waitForSelector('#conn[data-s="on"]');
    await page.waitForSelector('#dlg-pin-offer[open]');
    await page.click('#dlg-pin-offer button[value=no]');
    return page;
  };
  const pin = async (page, digits) => { for (const d of digits) await page.click(`#keypad button:text-is("${d}")`); };
  const alice = await mk('alice');
  const bob = await mk('bob');

  // Алиса пишет Бобу
  await alice.click('#add-btn');
  await alice.fill('#add-name', 'bob');
  await alice.click('#add-ok');
  await alice.waitForSelector('#chat-view:not([hidden])');
  await alice.fill('#input', SECRET);
  await alice.click('.send');

  // Боб получает
  await bob.waitForSelector('.chat-item');
  await bob.click('.chat-item');
  await bob.waitForSelector(`.msg.in >> text=${SECRET}`, { timeout: 5000 });
  // у Алисы — «доставлено»
  await alice.waitForSelector('.msg.out .st[data-s="delivered"]', { timeout: 5000 });

  // Боб отвечает
  await bob.fill('#input', 'Привет, Алиса!');
  await bob.press('#input', 'Enter');
  await alice.waitForSelector('.msg.in >> text=Привет, Алиса!', { timeout: 5000 });

  // Коды безопасности совпадают у обоих
  const code = async (p) => { await p.click('#verify-btn'); const t = await p.textContent('#safety'); await p.click('#dlg-verify button[value=ok]'); return t; };
  const ca = await code(alice), cb = await code(bob);
  if (ca !== cb || ca.length !== 30) fail(`коды не совпали: ${ca} / ${cb}`);
  await alice.waitForSelector('#verify-btn.ok');

  // Офлайн-доставка: Боб закрывает вкладку, Алиса пишет, Боб возвращается
  const bobCtx = bob.context();
  await bob.close();
  await alice.fill('#input', 'Пока тебя не было');
  await alice.click('.send');
  await alice.waitForSelector('.msg.out:last-child .st[data-s="sent"]');
  const bob2 = await bobCtx.newPage();
  await bob2.goto(URL);
  await bob2.waitForSelector('.ci-unread');
  await bob2.click('.chat-item');
  await bob2.waitForSelector('.msg.in >> text=Пока тебя не было', { timeout: 5000 });

  // Вход с нового устройства по паролю: неверный пароль отвергается, верный — восстанавливает ключи
  const dev2 = await (await browser.newContext()).newPage();
  dev2.on('pageerror', (e) => fail(`dev2: ${e.message}`));
  await dev2.goto(URL);
  await dev2.fill('#setup-name', 'bob');
  await dev2.fill('#setup-pass', 'wrong password');
  await dev2.click('#setup-submit');
  await dev2.waitForSelector('#setup-error:text("Неверный логин или пароль")');
  await dev2.fill('#setup-pass', PASS);
  await dev2.click('#setup-submit');
  await dev2.waitForSelector('#dlg-pin-offer[open]');
  await dev2.click('#dlg-pin-offer button[value=yes]');
  await pin(dev2, '1234'); await pin(dev2, '1234');
  await dev2.waitForSelector('#lock', { state: 'hidden' });
  await dev2.waitForSelector('#conn[data-s="on"]');
  await alice.fill('#input', 'Сообщение на второе устройство');
  await alice.click('.send');
  await dev2.waitForSelector('.chat-item');
  await dev2.click('.chat-item');
  await dev2.waitForSelector('.msg.in >> text=Сообщение на второе устройство', { timeout: 5000 });

  // Пин-код после перезапуска: неверный — ошибка, верный — открывает
  await dev2.reload();
  await dev2.waitForSelector('#lock:not([hidden])');
  if (await dev2.isVisible('#main')) fail('чаты видны до ввода пин-кода');
  await pin(dev2, '0000');
  await dev2.waitForSelector('#lock-error:text("Неверный")');
  await pin(dev2, '1234');
  await dev2.waitForSelector('#lock', { state: 'hidden' });
  await dev2.waitForSelector('#conn[data-s="on"]');

  if (shots) {
    await alice.screenshot({ path: path.join(shots, 'desktop.png') });
    const m = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2 });
    const mp = await m.newPage();
    await mp.goto(URL);
    await mp.click('.tab[data-mode=register]');
    await mp.screenshot({ path: path.join(shots, 'mobile-setup.png') });
    const lp = await (await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2 })).newPage();
    await lp.goto(URL); await lp.fill('#setup-name', 'bob'); await lp.fill('#setup-pass', PASS); await lp.click('#setup-submit');
    await lp.waitForSelector('#dlg-pin-offer[open]'); await lp.screenshot({ path: path.join(shots, 'mobile-pin-offer.png') });
    await lp.click('#dlg-pin-offer button[value=yes]'); await pin(lp, '12');
    await lp.screenshot({ path: path.join(shots, 'mobile-pin.png') });
  }

  // Проверка сервера: открытого текста нет
  await new Promise((r) => setTimeout(r, 400));
  const dbText = fs.readFileSync(path.join(DATA, 'db.json'), 'utf8');
  for (const s of [SECRET, 'Привет', 'Пока тебя', 'второе устройство', PASS]) if (dbText.includes(s)) fail('открытый текст на сервере: ' + s);

  console.log('OK: регистрация по паролю, вход со второго устройства, пин-код, шифрованная переписка, доставка, офлайн-очередь, коды безопасности');
} catch (e) {
  fail(e.stack || e.message);
} finally {
  await browser.close();
  srv.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
}
