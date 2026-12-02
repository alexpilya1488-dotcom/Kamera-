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
const SECRET = 'Секретное сообщение ' + Math.random().toString(36).slice(2);

const srv = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, PORT, DATA_DIR: DATA }, stdio: 'inherit' });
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
    await page.fill('#setup-name', name);
    await page.click('#setup-form button[type=submit]');
    await page.waitForSelector('#main:not([hidden])');
    await page.waitForSelector('#conn[data-s="on"]');
    return page;
  };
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

  if (shots) {
    await alice.screenshot({ path: path.join(shots, 'desktop.png') });
    const m = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2 });
    const mp = await m.newPage();
    await mp.goto(URL);
    await mp.screenshot({ path: path.join(shots, 'mobile-setup.png') });
  }

  // Проверка сервера: открытого текста нет
  await new Promise((r) => setTimeout(r, 400));
  const dbText = fs.readFileSync(path.join(DATA, 'db.json'), 'utf8');
  for (const s of [SECRET, 'Привет', 'Пока тебя']) if (dbText.includes(s)) fail('открытый текст на сервере: ' + s);

  console.log('OK: регистрация, шифрованная переписка, доставка, офлайн-очередь, коды безопасности');
} catch (e) {
  fail(e.stack || e.message);
} finally {
  await browser.close();
  srv.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
}
