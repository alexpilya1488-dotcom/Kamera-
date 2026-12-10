// Настройки игры: графика, звук, управление, раскладка кнопок. Хранится в localStorage.
const KEY = 'fpv:settings';

export const DEFAULTS = {
  graphics: 'high',        // low | med | high
  shadows: true,
  master: 0.9, sfx: 1.0, engine: 0.7,
  mode: 'stab',            // stab | acro
  sens: 1.0,
  invertPitch: false,
  throttleMode: 'hold',    // hold | self (self = авто-удержание высоты в простом режиме)
  // раскладка: доли экрана 0..1 (x от края, y снизу) и размер
  layout: {
    left:  { x: 0.16, y: 0.26 },
    right: { x: 0.84, y: 0.26 },
    fire:  { x: 0.9,  y: 0.62 },
    size: 1.0,
  },
  drone: 'shmel', camera: 'std', weapon: 'plasma',
  progress: 0,             // пройдено уровней
};

export function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || '{}');
    return deepMerge(structuredClone(DEFAULTS), s);
  } catch { return structuredClone(DEFAULTS); }
}

export function save(s) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {}
}

function deepMerge(a, b) {
  for (const k in b) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) {
      a[k] = deepMerge(a[k] || {}, b[k]);
    } else a[k] = b[k];
  }
  return a;
}
