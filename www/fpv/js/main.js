import { DRONES, CAMERAS, WEAPONS, LEVELS } from './data.js';
import * as Settings from './settings.js';
import { Input } from './input.js';
import * as Audio from './audio.js';
import { Game } from './game.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
let settings = Settings.load();
let input, game;

// ---------- экраны ----------
function show(name) {
  $$('.screen').forEach(s => s.classList.add('hidden'));
  const el = $('#screen-' + name);
  if (el) el.classList.remove('hidden');
  const inGame = name === null;
  $('#hud').classList.toggle('hidden', !inGame);
  $('#hud-controls').classList.toggle('hidden', !inGame);
}
function hideAllScreens() { $$('.screen').forEach(s => s.classList.add('hidden')); }

$$('[data-go]').forEach(b => b.addEventListener('click', () => {
  Audio.play('ui', 0.5);
  const go = b.dataset.go;
  if (go === 'menu' && game && game.running) { game.running = false; }
  render(go);
}));

function render(screen) {
  if (screen === 'hangar') renderHangar();
  if (screen === 'settings') renderSettings();
  if (screen === 'levels') renderLevels();
  show(screen);
}

// ---------- ангар ----------
function renderHangar() {
  const pd = $('#pick-drone'); pd.innerHTML = '';
  DRONES.forEach(d => pd.append(optCard(d.id === settings.drone, d.name, d.cls, d.desc,
    [`тяга ${d.thrust}`, `масса ${(d.frameMass + d.batteryMass).toFixed(1)}`, `манёвр ${d.agility}`, `HP ${d.hp}`],
    () => { settings.drone = d.id; persist(); renderHangar(); })));
  const pc = $('#pick-camera'); pc.innerHTML = '';
  CAMERAS.forEach(c => pc.append(optCard(c.id === settings.camera, c.name, c.fov + '°', c.desc, [], () => {
    settings.camera = c.id; persist(); renderHangar();
  })));
  const pw = $('#pick-weapon'); pw.innerHTML = '';
  WEAPONS.forEach(w => pw.append(optCard(w.id === settings.weapon, w.name, 'масса ' + w.mass, w.desc, [], () => {
    settings.weapon = w.id; persist(); renderHangar();
  })));
  // подсказка о весе
  const d = DRONES.find(x => x.id === settings.drone);
  const w = WEAPONS.find(x => x.id === settings.weapon);
  const over = w.mass - d.maxPayload;
  $('#loadout-note').textContent = over > 0
    ? `⚠ «${w.name}» тяжелее, чем комфортно несёт «${d.name}»: дрон станет вялым и быстрее сядет батарея.`
    : `✓ «${d.name}» уверенно несёт «${w.name}».`;
}
function optCard(sel, name, cls, desc, stats, onClick) {
  const el = document.createElement('div');
  el.className = 'opt' + (sel ? ' sel' : '');
  el.innerHTML = `<div class="name">${name}</div><div class="cls">${cls}</div>
    <div class="d">${desc}</div>` + (stats.length ? `<div class="stats">${stats.map(s => `<span>${s}</span>`).join('')}</div>` : '');
  el.addEventListener('click', () => { Audio.play('select', 0.5); onClick(); });
  return el;
}

// ---------- уровни ----------
function renderLevels() {
  const list = $('#level-list'); list.innerHTML = '';
  LEVELS.forEach((lvl, i) => {
    const locked = i > settings.progress;
    const el = document.createElement('div');
    el.className = 'lvl' + (locked ? ' locked' : '');
    el.innerHTML = `<div class="num">${i + 1}</div>
      <div class="info"><div class="t">${lvl.name}</div><div class="d">${lvl.intro}</div></div>
      <div class="lock">${locked ? '🔒' : (i < settings.progress ? '✓' : '▶')}</div>`;
    if (!locked) el.addEventListener('click', () => startGame(i));
    list.append(el);
  });
}

// ---------- настройки ----------
function renderSettings() {
  const g = $('#set-graphics'); g.innerHTML = '';
  [['low', 'Низкая'], ['med', 'Средняя'], ['high', 'Высокая']].forEach(([v, n]) =>
    g.append(toggleOpt(settings.graphics === v, n, () => { settings.graphics = v; persist(); renderSettings(); })));
  $('#set-shadows').checked = settings.shadows;
  $('#set-master').value = settings.master;
  $('#set-sfx').value = settings.sfx;
  $('#set-engine').value = settings.engine;
  const m = $('#set-mode'); m.innerHTML = '';
  [['stab', 'Простой (стаб.)'], ['acro', 'Акро']].forEach(([v, n]) =>
    m.append(toggleOpt(settings.mode === v, n, () => { settings.mode = v; persist(); renderSettings(); })));
  $('#set-sens').value = settings.sens;
  $('#set-invert').checked = settings.invertPitch;
}
function toggleOpt(sel, name, onClick) {
  const el = document.createElement('div');
  el.className = 'opt' + (sel ? ' sel' : '');
  el.innerHTML = `<div class="name">${name}</div>`;
  el.addEventListener('click', () => { Audio.play('ui', 0.5); onClick(); });
  return el;
}
$('#set-shadows').addEventListener('change', e => { settings.shadows = e.target.checked; persist(); });
$('#set-invert').addEventListener('change', e => { settings.invertPitch = e.target.checked; persist(); });
['master', 'sfx', 'engine'].forEach(k => $('#set-' + k).addEventListener('input', e => {
  settings[k] = +e.target.value; Audio.setVolumes(settings); persist();
}));
$('#set-sens').addEventListener('input', e => { settings.sens = +e.target.value; persist(); });

// ---------- редактор раскладки ----------
function openLayout() {
  hideAllScreens(); $('#screen-layout').classList.remove('hidden');
  placeLayoutItems();
  $('#set-size').value = settings.layout.size;
}
function placeLayoutItems() {
  const map = { left: 'lay-left', right: 'lay-right', fire: 'lay-fire' };
  for (const [k, id] of Object.entries(map)) {
    const L = settings.layout[k];
    const el = $('#' + id);
    el.style.left = (L.x * innerWidth) + 'px';
    el.style.top = ((1 - L.y) * innerHeight) + 'px';
    el.style.transform = `scale(${settings.layout.size})`;
    makeDraggable(el, k);
  }
}
function makeDraggable(el, key) {
  if (el._drag) return; el._drag = true;
  const move = (x, y) => {
    x = Math.max(40, Math.min(innerWidth - 40, x));
    y = Math.max(40, Math.min(innerHeight - 40, y));
    el.style.left = x + 'px'; el.style.top = y + 'px';
    settings.layout[key] = { x: x / innerWidth, y: 1 - y / innerHeight };
  };
  const down = (e) => {
    e.preventDefault();
    const mv = (ev) => { const p = ev.touches ? ev.touches[0] : ev; move(p.clientX, p.clientY); };
    const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); persist(); };
    addEventListener('pointermove', mv); addEventListener('pointerup', up);
  };
  el.addEventListener('pointerdown', down);
}
$('#set-size').addEventListener('input', e => {
  settings.layout.size = +e.target.value;
  $$('.lay-item').forEach(el => el.style.transform = `scale(${settings.layout.size})`);
  persist();
});
$('#btn-layout').addEventListener('click', openLayout);
$('#btn-layout-done').addEventListener('click', () => { Audio.play('ok', 0.6); render('settings'); });

// ---------- размещение экранных кнопок по раскладке ----------
function applyLayout() {
  const L = settings.layout, sz = L.size;
  const place = (id, p, baseW) => {
    const el = $('#' + id);
    el.style.left = (p.x * innerWidth) + 'px';
    el.style.top = ((1 - p.y) * innerHeight) + 'px';
    if (el.classList.contains('stick')) el.style.width = el.style.height = (150 * sz) + 'px';
    else el.style.transform = `scale(${sz})`;
  };
  // базовые точки стиков (невидимые зоны); кнопка огня — видимая
  $('#fire-btn').style.left = (L.fire.x * innerWidth) + 'px';
  $('#fire-btn').style.top = ((1 - L.fire.y) * innerHeight) + 'px';
  $('#fire-btn').style.transform = `scale(${sz})`;
}

function persist() { Settings.save(settings); }

// ---------- UI-колбэки для игры ----------
const UI = {
  hud(g) {
    $('#g-batt').style.width = (g.drone.battPct() * 100) + '%';
    $('#g-hp').style.width = (Math.max(0, g.drone.hp / g.drone.spec.hp) * 100) + '%';
    $('#g-city').style.width = Math.max(0, g.cityHP) + '%';
    const alive = g.enemies.filter(e => !e.dead && !e.breached).length;
    $('#g-wave').textContent = `${LEVELS[g.levelIdx].name} · врагов: ${alive}`;
    $('#g-score').textContent = g.score;
    $('#g-weapon').textContent = g.wspec.kind === 'kamikaze'
      ? `${g.wspec.name} · заряды: ${g.strikes}` : g.wspec.name;
    $('#g-telemetry').textContent =
      `${g.drone.speed().toFixed(0)} м/с · высота ${g.drone.pos.y.toFixed(0)} · ${(g.drone.battPct() * 100).toFixed(0)}%`;
    let warn = '';
    if (g.strikeReady) warn += '🎯 ЦЕЛЬ В РАДИУСЕ — ЖМИ ОГОНЬ ДЛЯ ПОДРЫВА<br>';
    if (g.scannerAlive) warn += 'СКАНЕР АКТИВЕН — по вам наводится колонна<br>';
    if (g.drone.battPct() < 0.15) warn += 'БАТАРЕЯ НА ИСХОДЕ<br>';
    if (g.cityHP < 35) warn += 'ГОРОД ПОД УГРОЗОЙ';
    const wEl = $('#hud-warn');
    if (wEl.innerHTML !== warn) wEl.innerHTML = warn;
  },
  banner(title, text) {
    const b = $('#banner'); b.querySelector('h2').textContent = title;
    b.querySelector('p').textContent = text;
    b.classList.remove('hidden'); b.style.animation = 'none'; void b.offsetWidth;
    b.style.animation = 'fade 3s forwards';
    setTimeout(() => b.classList.add('hidden'), 3000);
  },
  toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.style.opacity = '1';
    clearTimeout(t._t); t._t = setTimeout(() => t.style.opacity = '0', 1800);
  },
  flashDamage() {
    const f = $('#dmg-flash'); f.style.opacity = '0.7';
    setTimeout(() => f.style.opacity = '0', 90);
  },
  win(g, hasNext) {
    showResult('Операция выполнена', hasNext ? 'Колонна остановлена. Город держится.' : 'Вы прошли все операции обороны!',
      g, hasNext);
  },
  lose(g, reason) { showResult('Провал', reason, g, false, true); },
};

function showResult(title, text, g, hasNext, retry) {
  persist();
  hideAllScreens();
  $('#hud').classList.add('hidden'); $('#hud-controls').classList.add('hidden');
  $('#res-title').textContent = title;
  $('#res-text').textContent = text;
  $('#res-stats').innerHTML = `<div class="note">Очки: ${g.score} · Город: ${Math.max(0, g.cityHP | 0)}%</div>`;
  $('#res-next').classList.toggle('hidden', !hasNext);
  $('#res-retry').classList.toggle('hidden', !retry && !hasNext ? false : false);
  $('#screen-result').classList.remove('hidden');
  Audio.play(title === 'Провал' ? 'warn' : 'ok', 0.8);
  $('#res-next').onclick = () => startGame(g.levelIdx + 1);
  $('#res-retry').onclick = () => startGame(g.levelIdx);
}

// ---------- запуск ----------
async function startGame(idx) {
  await Audio.initAudio(); Audio.setVolumes(settings);
  hideAllScreens();
  $('#loader').classList.remove('hidden');
  $('#loader-txt').textContent = 'Загрузка операции…';

  // пересоздаём игру под выбранный лоадаут/графику
  settings.mode = settings.mode; persist();
  input = input || new Input(settings);
  input.s = settings;
  input.setFireButton($('#fire-btn'));

  if (game) { try { game.running = false; } catch {} }
  game = new Game($('#game'), settings, input, UI);
  window.__game = game;
  await game.init();
  applyLayout();
  $('#loader').classList.add('hidden');
  show(null);
  await game.startLevel(idx);
}

// пауза
$('#pause-btn').addEventListener('click', () => {
  if (!game || !game.running) return;
  game.running = false; input.enabled = false;
  $('#screen-pause').classList.remove('hidden');
});
$('#btn-resume').addEventListener('click', () => {
  $('#screen-pause').classList.add('hidden');
  if (game) { game.running = true; game.last = performance.now(); input.enabled = true;
    requestAnimationFrame(t => game.loop(t)); }
});

addEventListener('resize', () => { if (game) applyLayout(); });

// старт
if (window.__bootTimer) clearTimeout(window.__bootTimer);
Audio.setVolumes(settings);
show('menu');
$('#loader').classList.add('hidden');
