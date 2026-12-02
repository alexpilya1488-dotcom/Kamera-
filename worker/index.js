// Матрёшка на Cloudflare Workers: сайт раздаётся как статика (www/),
// WebSocket /ws обслуживает один Durable Object «Hub» со встроенной SQLite.
// Логика протокола общая с Node-версией: server/core.js.
//
// Используется WebSocket Hibernation API: пока никто ничего не отправляет,
// объект «засыпает» и не тратит бесплатные лимиты, а соединения остаются
// открытыми. При пробуждении состояние загружается из хранилища.

import { DurableObject } from 'cloudflare:workers';
import { createHub } from '../server/core.js';

const PRUNE_EVERY = 6 * 3600e3;
const qkey = (p) => `q:${p.to}:${p.from}:${p.id}`;

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.conns = new WeakMap();
    // Пинг клиента раз в 30 с отвечается без пробуждения объекта.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    ctx.blockConcurrencyWhile(async () => {
      const db = { users: {}, queue: {}, meta: (await ctx.storage.get('meta')) || {} };
      for (const [k, u] of await ctx.storage.list({ prefix: 'u:' })) db.users[k.slice(2)] = u;
      for (const p of (await ctx.storage.list({ prefix: 'q:' })).values()) (db.queue[p.to] ||= []).push(p);
      for (const q of Object.values(db.queue)) q.sort((a, b) => a.rts - b.rts);
      this.db = db;

      // Изменённых пользователей пишем один раз за «такт» (меньше операций записи).
      const dirty = new Set();
      const flushUsers = () => {
        const batch = {};
        for (const n of dirty) if (db.users[n]) batch['u:' + n] = db.users[n];
        dirty.clear();
        const keys = Object.keys(batch);
        for (let i = 0; i < keys.length; i += 128)
          ctx.storage.put(Object.fromEntries(keys.slice(i, i + 128).map((k) => [k, batch[k]])));
      };
      const store = {
        user: (n) => { if (!dirty.size) queueMicrotask(flushUsers); dirty.add(n); },
        queueAdd: (p) => ctx.storage.put(qkey(p), p),
        queueDel: (ps) => { const k = ps.map(qkey); for (let i = 0; i < k.length; i += 128) ctx.storage.delete(k.slice(i, i + 128)); },
        meta: () => ctx.storage.put('meta', db.meta),
      };
      const admins = new Set(String(env.ADMINS ?? 'haski').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean));
      this.hub = createHub({ db, store, admins, transport: { all: () => this.all() } });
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
