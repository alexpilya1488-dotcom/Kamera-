// WebSocket-клиент с автопереподключением и запросами «вопрос-ответ».

export class Net extends EventTarget {
  constructor(url) {
    super();
    this.url = url;
    this.ws = null;
    this.rid = 0;
    this.pending = new Map();
    this.backoff = 500;
    this.closed = false;
  }

  connect() {
    this.closed = false;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.backoff = 500;
      // пинг раз в 30 с: мобильные сети и прокси не рвут «тихое» соединение
      clearInterval(this.hb);
      this.hb = setInterval(() => { if (ws.readyState === 1) ws.send('{"t":"ping"}'); }, 30000);
      this.emit('open');
    };
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'pong' && !m.rid) return;
      if (m.rid && this.pending.has(m.rid)) {
        const { resolve, reject, timer } = this.pending.get(m.rid);
        clearTimeout(timer);
        this.pending.delete(m.rid);
        m.t === 'error' ? reject(Object.assign(new Error(m.msg), { code: m.code })) : resolve(m);
        return;
      }
      this.emit(m.t, m);
    };
    ws.onclose = () => {
      clearInterval(this.hb);
      for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(new Error('Нет соединения')); }
      this.pending.clear();
      this.emit('close');
      if (!this.closed) {
        setTimeout(() => this.connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, 15000);
      }
    };
  }

  close() { this.closed = true; this.ws?.close(); }

  get isOpen() { return this.ws?.readyState === 1; }

  push(obj) { if (this.isOpen) this.ws.send(JSON.stringify(obj)); }

  request(obj, timeout = 10000) {
    return new Promise((resolve, reject) => {
      if (!this.isOpen) return reject(new Error('Нет соединения'));
      const rid = ++this.rid;
      const timer = setTimeout(() => { this.pending.delete(rid); reject(new Error('Сервер не ответил')); }, timeout);
      this.pending.set(rid, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ ...obj, rid }));
    });
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  on(type, fn) { this.addEventListener(type, (e) => fn(e.detail)); }
}
