// Звук: пул из CC0 .ogg + синтез двигателя. Громкость из настроек.
const files = {
  shot:    'sfx/laserSmall_000.ogg',
  plasma:  'sfx/forceField_000.ogg',
  rocket:  'sfx/spaceEngineSmall_000.ogg',
  emp:     'sfx/glitch_002.ogg',
  boom:    'sfx/explosionCrunch_000.ogg',
  boomBig: 'sfx/lowFrequency_explosion_000.ogg',
  hit:     'sfx/impactMetal_light_000.ogg',
  hitHard: 'sfx/impactMetal_heavy_000.ogg',
  warn:    'sfx/error_004.ogg',
  ui:      'sfx/click_001.ogg',
  ok:      'sfx/confirmation_001.ogg',
  select:  'sfx/select_001.ogg',
};

let ctx = null;
const buffers = {};
let noiseBuf = null;
let master = 1, sfxVol = 1, engVol = 1;
let eng = null; // узлы двигателя

export function setVolumes(v) {
  if (v.master != null) master = v.master;
  if (v.sfx != null) sfxVol = v.sfx;
  if (v.engine != null) engVol = v.engine;
  if (eng) eng.gain.gain.value = 0.0; // пересчитается в updateEngine
}

export async function initAudio() {
  if (ctx) { if (ctx.state === 'suspended') await ctx.resume(); return; }
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  await Promise.all(Object.entries(files).map(async ([k, p]) => {
    try {
      const ab = await (await fetch('assets/' + p)).arrayBuffer();
      buffers[k] = await ctx.decodeAudioData(ab);
    } catch (e) { /* звук не критичен */ }
  }));
  // буфер шума для выстрелов
  const nlen = Math.floor(ctx.sampleRate * 0.3);
  noiseBuf = ctx.createBuffer(1, nlen, ctx.sampleRate);
  const nd = noiseBuf.getChannelData(0);
  for (let i = 0; i < nlen; i++) nd[i] = Math.random() * 2 - 1;

  // синтез двигателя (плавный гул, зависит от газа)
  const osc1 = ctx.createOscillator(); osc1.type = 'sawtooth'; osc1.frequency.value = 70;
  const osc2 = ctx.createOscillator(); osc2.type = 'square'; osc2.frequency.value = 105;
  const g = ctx.createGain(); g.gain.value = 0;
  const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 400;
  osc1.connect(lp); osc2.connect(lp); lp.connect(g); g.connect(ctx.destination);
  osc1.start(); osc2.start();
  eng = { osc1, osc2, gain: g, lp };
}

export function play(name, vol = 1, rate = 1) {
  if (!ctx || !buffers[name]) return;
  const src = ctx.createBufferSource();
  src.buffer = buffers[name];
  src.playbackRate.value = rate;
  const g = ctx.createGain();
  g.gain.value = vol * sfxVol * master;
  src.connect(g); g.connect(ctx.destination);
  src.start();
}

// Выстрел как из автомата: резкий щелчок (шум) + низкий толчок.
export function playGun(vol = 1) {
  if (!ctx || !noiseBuf) return;
  const t = ctx.currentTime;
  const amp = vol * sfxVol * master;
  // тело: шум через ЛП с быстрым спадом
  const src = ctx.createBufferSource();
  src.buffer = noiseBuf; src.playbackRate.value = 0.85 + Math.random() * 0.3;
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(3600, t);
  lp.frequency.exponentialRampToValueAtTime(500, t + 0.09);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(amp, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0006, t + 0.11);
  src.connect(lp); lp.connect(g); g.connect(ctx.destination);
  src.start(t); src.stop(t + 0.18);
  // низкий «толчок» ствола
  const o = ctx.createOscillator();
  o.type = 'triangle';
  o.frequency.setValueAtTime(160, t);
  o.frequency.exponentialRampToValueAtTime(55, t + 0.09);
  const og = ctx.createGain();
  og.gain.setValueAtTime(amp * 0.7, t);
  og.gain.exponentialRampToValueAtTime(0.001, t + 0.11);
  o.connect(og); og.connect(ctx.destination);
  o.start(t); o.stop(t + 0.13);
}

// Взрыв: резкий треск + тело из отфильтрованного шума + низкий суб-бум.
// power ~ размер взрыва (0.6 маленький … 1.4 большой).
export function playBoom(power = 1, vol = 1) {
  if (!ctx || !noiseBuf) return;
  const t = ctx.currentTime;
  const amp = vol * sfxVol * master;
  const dur = 0.45 + power * 0.7;
  // 1) тело взрыва: шум (зациклен) через ЛП с длинным спадом частоты и громкости
  const src = ctx.createBufferSource();
  src.buffer = noiseBuf; src.loop = true;
  src.playbackRate.value = 0.5 + Math.random() * 0.2;
  const lp = ctx.createBiquadFilter(); lp.type = 'lowpass';
  lp.frequency.setValueAtTime(600 + 1800 * power, t);
  lp.frequency.exponentialRampToValueAtTime(110, t + dur);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(amp, t + 0.012);     // мгновенная атака
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  src.connect(lp); lp.connect(g); g.connect(ctx.destination);
  src.start(t); src.stop(t + dur + 0.05);
  // 2) суб-бум: синус со свипом вниз — ударная волна
  const o = ctx.createOscillator(); o.type = 'sine';
  o.frequency.setValueAtTime(150 * Math.sqrt(power), t);
  o.frequency.exponentialRampToValueAtTime(30, t + dur * 0.8);
  const og = ctx.createGain();
  og.gain.setValueAtTime(amp * 1.1, t);
  og.gain.exponentialRampToValueAtTime(0.001, t + dur * 0.9);
  o.connect(og); og.connect(ctx.destination);
  o.start(t); o.stop(t + dur);
  // 3) треск детонации: короткий ВЧ-шум в самом начале
  const cr = ctx.createBufferSource();
  cr.buffer = noiseBuf; cr.playbackRate.value = 1.3 + Math.random() * 0.3;
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1400;
  const cg = ctx.createGain();
  cg.gain.setValueAtTime(amp * 0.85, t);
  cg.gain.exponentialRampToValueAtTime(0.001, t + 0.13);
  cr.connect(hp); hp.connect(cg); cg.connect(ctx.destination);
  cr.start(t); cr.stop(t + 0.16);
}

// throttle 0..1, speed для питча
export function updateEngine(throttle, speed) {
  if (!eng) return;
  const lvl = Math.max(0, throttle);
  eng.gain.gain.value = (0.02 + lvl * 0.12) * engVol * master;
  eng.osc1.frequency.value = 60 + lvl * 120 + speed * 1.5;
  eng.osc2.frequency.value = 95 + lvl * 160 + speed * 2;
  eng.lp.frequency.value = 350 + lvl * 1800;
}

export function stopEngine() { if (eng) eng.gain.gain.value = 0; }
