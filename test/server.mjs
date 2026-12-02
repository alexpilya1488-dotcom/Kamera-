// Запуск сервера для тестов: TARGET=node (по умолчанию) или TARGET=worker (локальный Cloudflare через wrangler dev).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function startServer({ admins } = {}) {
  const port = 18000 + Math.floor(Math.random() * 3000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matreshka-'));
  const worker = process.env.TARGET === 'worker';
  const proc = worker
    ? spawn('node_modules/.bin/wrangler', ['dev', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', dir,
        ...(admins ? ['--var', `ADMINS:${admins}`] : []), '--log-level', 'warn'],
      { env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', NO_PROXY: '127.0.0.1,localhost' }, stdio: ['ignore', 'ignore', 'inherit'], detached: true })
    : spawn(process.execPath, ['server/index.js'],
      { env: { ...process.env, PORT: String(port), DATA_DIR: dir, DATABASE_URL: '', ...(admins ? { ADMINS: admins } : {}) }, stdio: 'inherit' });
  const url = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(url + 'health')).ok) break; } catch { /* ещё стартует */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return {
    url,
    // всё, что сервер записал на диск (JSON-файл или файлы SQLite), — для проверки «нет открытого текста»
    dump() {
      const out = [];
      const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : out.push(fs.readFileSync(p)); } };
      walk(dir);
      return Buffer.concat(out);
    },
    // есть ли строка в хранилище: Node пишет UTF-8, хранилище Cloudflare — UTF-16 для не-латиницы
    has(str) {
      const buf = this.dump();
      return buf.includes(Buffer.from(str, 'utf8')) || buf.includes(Buffer.from(str, 'utf16le'));
    },
    async stop() {
      try { worker ? process.kill(-proc.pid, 'SIGTERM') : proc.kill('SIGTERM'); } catch { /* уже завершён */ }
      await new Promise((r) => setTimeout(r, 500));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
