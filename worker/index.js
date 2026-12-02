// Матрёшка на Cloudflare Workers: сайт раздаётся как статика (www/),
// WebSocket /ws обслуживает один Durable Object «Hub» со встроенной SQLite.
// Логика протокола общая с Node-версией: server/core.js.
//
// Используется WebSocket Hibernation API: пока никто ничего не отправляет,
// объект «засыпает» и не тратит бесплатные лимиты, а соединения остаются
// открытыми. При пробуждении состояние загружается из хранилища.

import { DurableObject } from 'cloudflare:workers';
import { createHub, DEFAULT_ICE } from '../server/core.js';

const PRUNE_EVERY = 6 * 3600e3;
const qkey = (p) => `q:${p.to}:${p.from}:${p.id}`;

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.conns = new WeakMap();
    // Пинг клиента раз в 30 с отвечается без пробуждения объекта.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    ctx.blockConcurrencyWhile(async () => {
      const db = { users: {}, queue: {}, groups: {}, meta: (await ctx.storage.get('meta')) || {} };
      for (const [k, u] of await ctx.storage.list({ prefix: 'u:' })) db.users[k.slice(2)] = u;
      for (const [k, g] of await ctx.storage.list({ prefix: 'g:' })) db.groups[k.slice(2)] = g;
      db.blobs = {};
      for (const [k, b] of await ctx.storage.list({ prefix: 'bm:' })) db.blobs[k.slice(3)] = b;
      for (const p of (await ctx.storage.list({ prefix: 'q:' })).values()) (db.queue[p.to] ||= []).push(p);
      for (const q of Object.values(db.queue)) q.sort((a, b) => a.rts - b.rts);
      this.db = db;

      // Изменённых пользователей пишем один раз за «такт» (меньше операций записи).
      // Ключи: u:<логин> — пользователь, g:<id> — группа/канал, bm:<id> — описание файла;
      // b:<id>:<n> — куски зашифрованных файлов и ph:… — фото (их не держим в памяти).
      const dirty = new Set();
      const flush = () => {
        const batch = {}, gone = [];
        for (const k of dirty) {
          const v = k.startsWith('u:') ? db.users[k.slice(2)] : k.startsWith('bm:') ? db.blobs[k.slice(3)] : db.groups[k.slice(2)];
          if (v) batch[k] = v; else gone.push(k);
        }
        dirty.clear();
        const keys = Object.keys(batch);
        for (let i = 0; i < keys.length; i += 128)
          ctx.storage.put(Object.fromEntries(keys.slice(i, i + 128).map((k) => [k, batch[k]])));
        for (let i = 0; i < gone.length; i += 128) ctx.storage.delete(gone.slice(i, i + 128));
      };
      const mark = (k) => { if (!dirty.size) queueMicrotask(flush); dirty.add(k); };
      const store = {
        user: (n) => mark('u:' + n),
        group: (id) => mark('g:' + id),
        blobMeta: (id) => mark('bm:' + id),
        blobPut: (k, v) => ctx.storage.put(k, v),
        blobGet: (k) => ctx.storage.get(k),
        blobDel: (ks) => { for (let i = 0; i < ks.length; i += 128) ctx.storage.delete(ks.slice(i, i + 128)); },
        queueAdd: (p) => ctx.storage.put(qkey(p), p),
        queueDel: (ps) => { const k = ps.map(qkey); for (let i = 0; i < k.length; i += 128) ctx.storage.delete(k.slice(i, i + 128)); },
        meta: () => ctx.storage.put('meta', db.meta),
      };
      const admins = new Set(String(env.ADMINS ?? 'haski').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean));
      let iceServers = DEFAULT_ICE;
      try { if (env.ICE_SERVERS) iceServers = JSON.parse(env.ICE_SERVERS); } catch { /* неверный JSON — оставляем STUN */ }
      this.hub = createHub({ db, store, admins, iceServers, transport: { all: () => this.all() } });
      if (!(await ctx.storage.getAlarm())) await ctx.storage.setAlarm(Date.now() + PRUNE_EVERY);
    });
  }

  wrap(ws) {
    let c = this.conns.get(ws);
    if (!c) {
      const data = ws.deserializeAttachment() || {};
      c = {
        data,
        persist: () => { try { ws.serializeAttachment(data); } catch { /* слишком большое — не критично */ } },
        send: (s) => ws.send(s),
        close: () => ws.close(1000, 'bye'),
      };
      this.conns.set(ws, c);
    }
    return c;
  }

  all() {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === 1).map((ws) => this.wrap(ws));
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    this.hub.onOpen(this.wrap(server));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, msg) {
    if (typeof msg === 'string') await this.hub.onMessage(this.wrap(ws), msg);
  }

  async webSocketClose(ws, code) {
    this.hub.onClose(this.wrap(ws));
    try { ws.close(code === 1005 ? 1000 : code, 'closed'); } catch { /* уже закрыт */ }
  }

  async webSocketError(ws) {
    this.hub.onClose(this.wrap(ws));
  }

  async alarm() {
    this.hub.prune();
    await this.ctx.storage.setAlarm(Date.now() + PRUNE_EVERY);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') return env.HUB.get(env.HUB.idFromName('main')).fetch(request);
    if (url.pathname === '/health') return new Response('ok');
    return env.ASSETS.fetch(request);
  },
};
