// Тест: группы (закрытые и открытые), каналы (открытые и закрытые), звонки.
import path from 'node:path';
import { createRequire } from 'node:module';
import { startServer } from './server.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

const PASS = 'correct horse battery';
const shots = process.env.SHOTS;
const srv = await startServer({ admins: 'boss' });
const URL = srv.url;
const fail = async (msg) => { console.error('FAIL:', msg); await srv.stop(); process.exit(1); };
// поддельные камера и микрофон для звонков
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });

async function user(name, { vp = { width: 1100, height: 720 }, url = URL } = {}) {
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, permissions: ['microphone', 'camera'] });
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
async function create(p, kind, title, open) {
  await p.click('#add-btn');
  await p.click(kind === 'channel' ? '#new-channel-btn' : '#new-group-btn');
  await p.fill('#gnew-name', title);
  if (open) await p.check('input[name="gnew-open"][value="open"]');
  await p.click('#gnew-ok');
  await p.waitForSelector(`#peer-name:text("${title}")`);
}
async function inviteLink(p) {
  await p.click('#info-btn');
  await p.waitForSelector('#ginfo-link:not(:empty)');
  const link = (await p.textContent('#ginfo-link')).trim();
  await p.click('#dlg-ginfo button[value=ok]');
  return link;
}
const send = async (p, text) => { await p.fill('#input', text); await p.click('.send'); };

try {
  const alice = await user('alice');
  const bob = await user('bob');
  const carol = await user('carol');

  // шапка и вкладки
  await alice.waitForSelector('.brand:text("Матрёшка")');
  await alice.click('#tab-settings');
  await alice.waitForSelector('#pane-settings:not([hidden]) #avatar-grid .pick');
  if (shots) await alice.screenshot({ path: path.join(shots, 'tab-settings.png') });
  await alice.click('#tab-chats');

  // 1. Закрытая группа: вступление только по ссылке
  await create(alice, 'group', 'Друзья');
  const link = await inviteLink(alice);
  if (!/#join=/.test(link)) fail('нет ссылки группы: ' + link);
  await bob.click('#add-btn');
  await bob.fill('#add-name', 'Друзья');
  await bob.waitForTimeout(700);
  if (await bob.locator('.suggest-item.group').count()) fail('закрытая группа видна в поиске');
  await bob.fill('#add-name', link);
  await bob.click('#add-ok');
  await bob.waitForSelector('#join-btn:text("Вступить")');
  await bob.click('#join-btn');
  await bob.waitForSelector('#composer:not([hidden])');
  // carol добавляет alice через «Добавить участника»
  await alice.click('#info-btn');
  await alice.fill('#ginfo-add', 'carol');
  await alice.click('#ginfo-add-btn');
  await alice.waitForSelector('.gm-who:has-text("carol")');
  await alice.click('#dlg-ginfo button[value=ok]');
  await alice.waitForSelector('#peer-status:has-text("3 участника")');

  await send(alice, 'Всем привет в группе');
  await bob.waitForSelector('.msg.in >> text=Всем привет в группе');
  await bob.waitForSelector('.msg.in .from:text("alice")');
  await carol.waitForSelector('.chat-item:has-text("Друзья")');
  await carol.click('.chat-item:has-text("Друзья")');
  await carol.waitForSelector('.msg.in >> text=Всем привет в группе');
  await send(bob, 'Привет от Боба');
  await alice.waitForSelector('.msg.in >> text=Привет от Боба');
  await carol.waitForSelector('.msg.in >> text=Привет от Боба');
  if (shots) await carol.screenshot({ path: path.join(shots, 'group.png') });

  // удаление участника
  await alice.click('#info-btn');
  alice.once('dialog', (d) => d.accept());
  await alice.click('.gm:has-text("carol") button:text("Удалить")');
  await carol.waitForSelector('#readonly-bar:text("удалили")');
  await alice.click('#dlg-ginfo button[value=ok]');
  await send(alice, 'Без Кэрол');
  await bob.waitForSelector('.msg.in >> text=Без Кэрол');
  await carol.waitForTimeout(500);
  if (await carol.locator('text=Без Кэрол').count()) fail('удалённый участник получил сообщение');

  // 2. Открытый канал: находится в поиске, история видна новым подписчикам
  await create(bob, 'channel', 'Новости Матрёшки', true);
  await send(bob, 'Первый пост канала');
  await bob.waitForSelector('.msg.out .st[data-s="sent"]');
  await carol.click('#add-btn');
  await carol.fill('#add-name', 'новости');
  await carol.waitForSelector('.suggest-item.group:has-text("Новости Матрёшки")');
  await carol.click('.suggest-item.group:has-text("Новости Матрёшки")');
  await carol.waitForSelector('.msg.in >> text=Первый пост канала');
  await carol.waitForSelector('#join-btn:text("Подписаться")');
  await carol.click('#join-btn');
  await carol.waitForSelector('#readonly-bar:not([hidden])');
  if (!(await carol.locator('#composer').isHidden())) fail('подписчик может писать в канал');
  await send(bob, 'Второй пост');
  await carol.waitForSelector('.msg.in >> text=Второй пост');
  if (shots) await carol.screenshot({ path: path.join(shots, 'channel.png') });

  // 3. Закрытый канал: сквозное шифрование, по ссылке
  await create(alice, 'channel', 'Секретный канал', false);
  const clink = await inviteLink(alice);
  await bob.click('#add-btn');
  await bob.fill('#add-name', clink);
  await bob.click('#add-ok');
  await bob.click('#join-btn');
  await bob.waitForSelector('#readonly-bar:not([hidden])');
  await send(alice, 'Секретный пост');
  await bob.waitForSelector('.msg.in >> text=Секретный пост');

  // 4. Звонок alice → bob
  await alice.click('#tab-chats');
  await bob.click('#tab-chats');
  await alice.click('#add-btn');
  await alice.fill('#add-name', 'bob');
  await alice.click('#add-ok');
  await alice.waitForSelector('#peer-name:text("bob")');
  await alice.click('#call-audio-btn');
  await bob.waitForSelector('#call:not([hidden]) #call-incoming:not([hidden])');
  if (shots) await bob.screenshot({ path: path.join(shots, 'call-incoming.png') });
  await bob.click('#call-accept-video');
  await alice.waitForSelector('#call-status:text-matches("^\\\\d\\\\d:\\\\d\\\\d$")', { timeout: 20000 });
  await bob.waitForSelector('#call-status:text-matches("^\\\\d\\\\d:\\\\d\\\\d$")', { timeout: 20000 });
  if (shots) await alice.screenshot({ path: path.join(shots, 'call.png') });
  await bob.click('#call-hangup');
  await alice.waitForSelector('#call', { state: 'hidden' });
  await alice.click('#tab-calls');
  await alice.waitForSelector('.call-item:has-text("bob")');
  if (shots) await alice.screenshot({ path: path.join(shots, 'tab-calls.png') });

  // пропущенный: carol звонит bob, тот отклоняет
  await carol.click('#tab-chats');
  await carol.click('#add-btn');
  await carol.fill('#add-name', 'bob');
  await carol.click('#add-ok');
  await carol.click('#call-audio-btn');
  await bob.waitForSelector('#call-incoming:not([hidden])');
  await bob.click('#call-decline');
  await carol.waitForSelector('#toast:text("отклонён")');
  // пропущенный: carol звонит снова и сбрасывает до ответа
  await carol.click('#call-audio-btn');
  await bob.waitForSelector('#call-incoming:not([hidden])');
  await carol.click('#call-hangup');
  await bob.waitForSelector('#call', { state: 'hidden' });
  await bob.waitForSelector('#tab-missed:not([hidden])');
  await bob.click('#tab-calls');
  await bob.waitForSelector('.call-item.missed:has-text("carol")');
  await bob.waitForSelector('#tab-missed', { state: 'hidden' });

  // На сервере нет текста закрытых групп/каналов
  await new Promise((r) => setTimeout(r, 400));
  for (const s of ['Всем привет в группе', 'Привет от Боба', 'Секретный пост']) if (srv.has(s)) fail('на сервере открытый текст: ' + s);
  // проверка самой проверки: публичный пост должен находиться
  if (!srv.has('Первый пост канала')) fail('пост открытого канала не сохранился на сервере');

  console.log('OK: вкладки, закрытые/открытые группы, каналы, удаление участника, звонок, отклонённый и пропущенный звонки');
} catch (e) {
  fail(e.stack || e.message);
} finally {
  await browser.close();
  await srv.stop();
  process.exit(process.exitCode || 0);
}
