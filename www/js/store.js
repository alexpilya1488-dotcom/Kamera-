// Локальное хранилище на IndexedDB: ключи, контакты, история.
// История хранится только на этом устройстве — на сервере её нет.

const DB_NAME = 'matreshka';
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('kv');
      db.createObjectStore('contacts', { keyPath: 'name' });
      const m = db.createObjectStore('messages', { keyPath: 'id' });
      m.createIndex('peer_ts', ['peer', 'ts']);
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then((v) => { out = v; });
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
  });
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const kv = {
  get: (k) => tx('kv', 'readonly', (s) => req(s.get(k))),
  set: (k, v) => tx('kv', 'readwrite', (s) => { s.put(v, k); }),
  del: (k) => tx('kv', 'readwrite', (s) => { s.delete(k); }),
};

export const contacts = {
  all: () => tx('contacts', 'readonly', (s) => req(s.getAll())),
  get: (name) => tx('contacts', 'readonly', (s) => req(s.get(name))),
  put: (c) => tx('contacts', 'readwrite', (s) => { s.put(c); }),
  del: (name) => tx('contacts', 'readwrite', (s) => { s.delete(name); }),
};

export const messages = {
  get: (id) => tx('messages', 'readonly', (s) => req(s.get(id))),
  put: (m) => tx('messages', 'readwrite', (s) => { s.put(m); }),
  forPeer: (peer) => tx('messages', 'readonly', (s) =>
    req(s.index('peer_ts').getAll(IDBKeyRange.bound([peer, 0], [peer, Infinity])))),
  delPeer: (peer) => tx('messages', 'readwrite', async (s) => {
    const keys = await req(s.index('peer_ts').getAllKeys(IDBKeyRange.bound([peer, 0], [peer, Infinity])));
    keys.forEach((k) => s.delete(k));
  }),
};

export async function wipeAll() {
  const db = await open();
  db.close();
  dbp = null;
  await new Promise((res) => { const r = indexedDB.deleteDatabase(DB_NAME); r.onsuccess = r.onerror = r.onblocked = () => res(); });
}
