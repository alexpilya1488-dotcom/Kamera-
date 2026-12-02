// Звонки: WebRTC напрямую между устройствами.
//
// Сигналы (offer/answer) шифруются тем же ключом пары, что и сообщения, и идут
// через сервер только пока оба в сети. В SDP лежат отпечатки ключей DTLS, поэтому
// сервер не может незаметно встать посередине: подменить SDP он не в состоянии.
// Сам звук и видео шифруются DTLS-SRTP и идут напрямую (или через TURN, если задан).

import * as C from './crypto.js';
import { kv } from './store.js';

const RING_TIMEOUT = 45e3;
const ICE_WAIT = 2500;

let ctx = null;       // зависимости из app.js
let call = null;      // текущий звонок
let ringer = null;

export function initCalls(deps) {
  ctx = deps;
  const $ = (id) => document.getElementById(id);
  $('call-hangup').addEventListener('click', () => hangup('ended'));
  $('call-decline').addEventListener('click', () => decline());
  $('call-accept-audio').addEventListener('click', () => accept(false));
  $('call-accept-video').addEventListener('click', () => accept(true));
  $('call-mic').addEventListener('click', () => toggleTrack('audio'));
  $('call-cam').addEventListener('click', () => toggleTrack('video'));
}

export const inCall = () => !!call;

// ---------- шифрованные сигналы ----------
async function signal(peer, body) {
  const { state } = ctx;
  const c = state.contacts.get(peer);
  const id = C.randomId();
  const key = await C.chatKey(state.identity, state.me.name, peer, c.ecdh);
  const box = await C.encryptMessage(key, { from: state.me.name, to: peer, id }, { type: 'call', ...body });
  await state.net.request({ t: 'call', to: peer, id, ...box });
}

export async function onSignal(p) {
  const { state, ensureContact } = ctx;
  let c, body;
  try {
    c = await ensureContact(p.from, { hidden: true });
    const key = await C.chatKey(state.identity, state.me.name, c.name, c.ecdh);
    body = await C.decryptMessage(key, { ...p, to: state.me.name });
  } catch { return; }
  if (body.type !== 'call' || typeof body.cid !== 'string') return;
  const mine = call && call.cid === body.cid && call.peer === p.from;

  switch (body.k) {
    case 'offer':
      if (call) { signal(p.from, { k: 'busy', cid: body.cid }).catch(() => {}); logCall({ cid: body.cid, peer: p.from, dir: 'in', video: !!body.video, status: 'missed' }); return; }
      incoming(p.from, body);
      return;
    case 'answer':
      if (!mine || call.dir !== 'out' || call.answered) return;
      call.answered = true;
      try { await call.pc.setRemoteDescription({ type: 'answer', sdp: String(body.sdp) }); setStatus('Соединение…'); }
      catch { finish('failed', 'Не удалось соединиться'); }
      return;
    case 'busy': if (mine) finish('busy', 'Собеседник разговаривает'); return;
    case 'decline': if (mine) finish('declined', 'Звонок отклонён'); return;
    case 'cancel': if (mine) finish('missed', ''); return;
    case 'hangup': if (mine) finish('ended', 'Звонок завершён'); return;
  }
}

// ---------- исходящий ----------
export async function startCall(peer, video) {
  const { state, toast } = ctx;
  if (call) return toast('Вы уже разговариваете');
  if (!state.net?.isOpen) return toast('Нет соединения с сервером');
  const c = state.contacts.get(peer);
  if (c?.pending) return toast('Сначала проверьте новые ключи собеседника');
  call = { cid: C.randomId(), peer, dir: 'out', video, started: Date.now() };
  showScreen('Звоним…');
  try {
    call.stream = await getMedia(video);
    showLocal();
    call.pc = makePC();
    for (const t of call.stream.getTracks()) call.pc.addTrack(t, call.stream);
    if (!video) call.pc.addTransceiver('video', { direction: 'recvonly' });
    await call.pc.setLocalDescription(await call.pc.createOffer());
    await iceGathered(call.pc);
    if (!call) return;
    await signal(peer, { k: 'offer', cid: call.cid, sdp: call.pc.localDescription.sdp, video });
    setStatus('Вызов…');
    ringback(true);
    call.timer = setTimeout(() => { if (call && !call.connected) hangup('noanswer'); }, RING_TIMEOUT);
  } catch (e) {
    finish('failed', e.code === 'offline' ? 'Собеседник не в сети' : mediaError(e));
  }
}

// ---------- входящий ----------
function incoming(peer, offer) {
  call = { cid: offer.cid, peer, dir: 'in', video: !!offer.video, offer, started: Date.now() };
  showScreen(offer.video ? 'Входящий видеозвонок' : 'Входящий звонок', true);
  ring(true);
  ctx.notify?.(peer, offer.video ? 'Входящий видеозвонок' : 'Входящий звонок');
  call.timer = setTimeout(() => { if (call && !call.accepted) finish('missed', ''); }, RING_TIMEOUT);
}

async function accept(video) {
  if (!call || call.dir !== 'in' || call.accepted) return;
  call.accepted = true;
  call.video = video;
  ring(false);
  document.getElementById('call-incoming').hidden = true;
  document.getElementById('call-active').hidden = false;
  setStatus('Соединение…');
  try {
    call.stream = await getMedia(video);
    showLocal();
    call.pc = makePC();
    await call.pc.setRemoteDescription({ type: 'offer', sdp: String(call.offer.sdp) });
    for (const t of call.stream.getTracks()) call.pc.addTrack(t, call.stream);
    await call.pc.setLocalDescription(await call.pc.createAnswer());
    await iceGathered(call.pc);
    if (!call) return;
    await signal(call.peer, { k: 'answer', cid: call.cid, sdp: call.pc.localDescription.sdp });
  } catch (e) {
    signal(call.peer, { k: 'hangup', cid: call.cid }).catch(() => {});
    finish('failed', mediaError(e));
  }
}

function decline() {
  if (!call) return;
  signal(call.peer, { k: 'decline', cid: call.cid }).catch(() => {});
  finish('declined', '');
}

function hangup(reason) {
  if (!call) return;
  const k = call.connected || call.dir === 'in' ? 'hangup' : 'cancel';
  signal(call.peer, { k, cid: call.cid }).catch(() => {});
  finish(reason === 'noanswer' ? 'noanswer' : 'ended', reason === 'noanswer' ? 'Не отвечает' : '');
}

// ---------- WebRTC ----------
function makePC() {
  const pc = new RTCPeerConnection({ iceServers: ctx.state.iceServers || [] });
  pc.ontrack = (e) => {
    const v = document.getElementById('call-remote');
    if (v.srcObject !== e.streams[0]) { v.srcObject = e.streams[0]; v.play().catch(() => {}); }
    const hasVideo = () => e.streams[0].getVideoTracks().some((t) => t.readyState === 'live' && !t.muted);
    const upd = () => document.getElementById('call').classList.toggle('has-remote-video', hasVideo());
    e.track.onunmute = upd; e.track.onmute = upd; e.track.onended = upd; upd();
  };
  pc.onconnectionstatechange = () => {
    if (!call || call.pc !== pc) return;
    const s = pc.connectionState;
    if (s === 'connected' && !call.connected) {
      call.connected = Date.now();
      clearTimeout(call.timer);
      ringback(false);
      tick();
    } else if (s === 'failed') finish('failed', 'Связь прервалась');
    else if (s === 'disconnected') setStatus('Плохая связь…');
  };
  return pc;
}

// ждём, пока соберутся адреса (без «trickle»: одно сообщение вместо десятков)
function iceGathered(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((res) => {
    const t = setTimeout(res, ICE_WAIT);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });
}

async function getMedia(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('nomedia'), { name: 'NotSupported' });
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: video ? { facingMode: 'user', width: { ideal: 1280 } } : false });
  } catch (e) {
    if (video && e.name !== 'NotAllowedError') return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    throw e;
  }
}

function mediaError(e) {
  if (e?.name === 'NotAllowedError') return 'Нет доступа к микрофону или камере. Разрешите его в настройках.';
  if (e?.name === 'NotFoundError') return 'Не найден микрофон';
  if (e?.name === 'NotSupported') return 'Звонки не поддерживаются в этом браузере';
  return e?.message || 'Не удалось позвонить';
}

function toggleTrack(kind) {
  if (!call?.stream) return;
  const tracks = kind === 'audio' ? call.stream.getAudioTracks() : call.stream.getVideoTracks();
  if (!tracks.length) return ctx.toast(kind === 'video' ? 'Камера не включена в этом звонке' : 'Нет микрофона');
  const on = !tracks[0].enabled;
  tracks.forEach((t) => { t.enabled = on; });
  document.getElementById(kind === 'audio' ? 'call-mic' : 'call-cam').classList.toggle('off', !on);
  if (kind === 'video') document.getElementById('call').classList.toggle('has-local-video', on);
}

// ---------- экран звонка ----------
function showScreen(status, isIncoming = false) {
  const { state, renderAvatar } = ctx;
  const c = state.contacts.get(call.peer);
  const $ = (id) => document.getElementById(id);
  renderAvatar($('call-avatar'), call.peer, c?.avatar || '');
  $('call-name').textContent = call.peer;
  $('call-incoming').hidden = !isIncoming;
  $('call-active').hidden = isIncoming;
  $('call-mic').classList.remove('off');
  $('call-cam').classList.remove('off');
  $('call').className = 'call';
  $('call').hidden = false;
  setStatus(status);
}

function showLocal() {
  const v = document.getElementById('call-local');
  v.srcObject = call.stream;
  v.play().catch(() => {});
  document.getElementById('call').classList.toggle('has-local-video', call.stream.getVideoTracks().length > 0);
}

function setStatus(t) { document.getElementById('call-status').textContent = t; }

function tick() {
  if (!call?.connected) return;
  const s = Math.floor((Date.now() - call.connected) / 1000);
  setStatus(`${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`);
  call.ticker = setTimeout(tick, 1000);
}

function finish(status, message) {
  if (!call) return;
  const c = call;
  call = null;
  clearTimeout(c.timer); clearTimeout(c.ticker);
  ring(false); ringback(false);
  try { c.pc?.close(); } catch { /* уже закрыт */ }
  c.stream?.getTracks().forEach((t) => t.stop());
  const $ = (id) => document.getElementById(id);
  $('call-remote').srcObject = null;
  $('call-local').srcObject = null;
  $('call').hidden = true;
  const dur = c.connected ? Math.round((Date.now() - c.connected) / 1000) : 0;
  const st = dur ? 'ok' : (c.dir === 'in' && !c.accepted ? (status === 'declined' ? 'declined' : 'missed') : status);
  logCall({ cid: c.cid, peer: c.peer, dir: c.dir, video: c.video, status: st, dur });
  if (message) ctx.toast(message);
}

// ---------- журнал звонков ----------
async function logCall(entry) {
  const list = (await kv.get('calls')) || [];
  if (list.some((x) => x.cid === entry.cid && x.dir === entry.dir)) return;
  list.unshift({ ts: Date.now(), ...entry });
  list.length = Math.min(list.length, 200);
  await kv.set('calls', list);
  if (entry.dir === 'in' && entry.status === 'missed') await kv.set('missedCalls', ((await kv.get('missedCalls')) || 0) + 1);
  ctx.onLog?.();
}

// ---------- звуки (без файлов: генерируем WebAudio) ----------
let actx = null;
function beepLoop(pattern) {
  try {
    actx ||= new (window.AudioContext || window.webkitAudioContext)();
    actx.resume?.();
  } catch { return null; }
  let stopped = false, t;
  const play = () => {
    if (stopped) return;
    let at = actx.currentTime;
    for (const [freq, len, gap] of pattern) {
      const o = actx.createOscillator(), g = actx.createGain();
      o.frequency.value = freq; o.type = 'sine';
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(0.18, at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, at + len);
      o.connect(g).connect(actx.destination);
      o.start(at); o.stop(at + len + 0.05);
      at += len + gap;
    }
    t = setTimeout(play, (at - actx.currentTime) * 1000 + 1200);
  };
  play();
  return () => { stopped = true; clearTimeout(t); };
}
function ring(on) {
  ringer?.(); ringer = null;
  if (on) { ringer = beepLoop([[660, 0.35, 0.1], [880, 0.35, 0.1], [660, 0.35, 0]]); navigator.vibrate?.([400, 200, 400]); }
}
let ringbackStop = null;
function ringback(on) {
  ringbackStop?.(); ringbackStop = null;
  if (on) ringbackStop = beepLoop([[425, 1.0, 0]]);
}
