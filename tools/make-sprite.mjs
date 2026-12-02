// Собирает SVG-спрайт из иконок Lucide (ISC) и вставляет его в www/index.html.
// Запуск: node tools/make-sprite.mjs   (после npm install)
import fs from 'node:fs';
import path from 'node:path';

const ICONS = [
  'plus', 'chevron-left', 'shield', 'shield-check', 'shield-alert', 'send-horizontal', 'lock', 'lock-keyhole',
  'delete', 'scan-line', 'qr-code', 'check', 'check-check', 'clock', 'circle-alert', 'triangle-alert',
  'copy', 'share-2', 'settings', 'user', 'image', 'palette', 'server', 'eye-off', 'link', 'key-round',
  'log-out', 'search', 'x', 'users', 'gift', 'sparkles', 'cat', 'smile', 'download',
  'message-circle', 'phone', 'phone-off', 'phone-incoming', 'phone-outgoing', 'phone-missed', 'video', 'video-off',
  'mic', 'mic-off', 'info', 'megaphone', 'user-plus', 'user-minus', 'trash-2', 'pencil', 'crown', 'globe',
  'paperclip', 'square', 'pause', 'play', 'file', 'file-text', 'brush', 'eraser', 'undo-2', 'ellipsis-vertical', 'camera', 'image-plus',
];
const dir = 'node_modules/lucide-static/icons';
const syms = ICONS.map((n) => {
  const svg = fs.readFileSync(path.join(dir, n + '.svg'), 'utf8');
  const inner = svg.replace(/^[\s\S]*?<svg[\s\S]*?>/, '').replace(/<\/svg>[\s\S]*$/, '')
    .replace(/\s*\n\s*/g, '').trim();
  return `<symbol id="i-${n}" viewBox="0 0 24 24">${inner}</symbol>`;
});
const sprite = `<!-- icons:start (Lucide, ISC License, https://lucide.dev) -->\n  <svg xmlns="http://www.w3.org/2000/svg" style="display:none">${syms.join('')}</svg>\n  <!-- icons:end -->`;
const f = 'www/index.html';
let html = fs.readFileSync(f, 'utf8');
if (html.includes('<!-- icons:start')) html = html.replace(/<!-- icons:start[\s\S]*?<!-- icons:end -->/, sprite);
else html = html.replace(/<body([^>]*)>/, `<body$1>\n  ${sprite}`);
fs.writeFileSync(f, html);
console.log(`Иконок в спрайте: ${ICONS.length}`);
