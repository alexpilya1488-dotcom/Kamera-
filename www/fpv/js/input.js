// Управление: два виртуальных стика + кнопка огня (телефон) и клавиатура/мышь (ПК).
// Режим mode2: левый стик = газ(верт)+рысканье(гор), правый = тангаж(верт)+крен(гор).

export class Input {
  constructor(settings) {
    this.s = settings;
    this.out = { throttle: 0, pitch: 0, roll: 0, yaw: 0, fire: false };
    this.sticks = { left: mkStick(), right: mkStick() };
    this.keys = {};
    this.fireHeld = false;
    this.enabled = false;
    this._bind();
  }

  _bind() {
    const el = document.getElementById('hud-controls');
    this.el = el;
    const onStart = (e) => {
      if (!this.enabled) return;
      for (const t of e.changedTouches || [e]) this._touchStart(t);
      e.preventDefault();
    };
    const onMove = (e) => {
      if (!this.enabled) return;
      for (const t of e.changedTouches || [e]) this._touchMove(t);
      e.preventDefault();
    };
    const onEnd = (e) => {
      if (!this.enabled) return;
      for (const t of e.changedTouches || [e]) this._touchEnd(t);
      e.preventDefault();
    };
    el.addEventListener('touchstart', onStart, { passive: false });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd, { passive: false });
    el.addEventListener('touchcancel', onEnd, { passive: false });

    // клавиатура (ПК)
    addEventListener('keydown', (e) => { this.keys[e.code] = true; if (e.code === 'Space') e.preventDefault(); });
    addEventListener('keyup', (e) => { this.keys[e.code] = false; });
  }

  _zoneOf(x, y) {
    // какая половина экрана — левый или правый стик; кнопка огня — особый узел
    const fire = this._fireBtn;
    if (fire) {
      const r = fire.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return 'fire';
    }
    return x < innerWidth / 2 ? 'left' : 'right';
  }

  _touchStart(t) {
    const z = this._zoneOf(t.clientX, t.clientY);
    if (z === 'fire') { this.fireHeld = true; this._fireId = t.identifier; return; }
    const st = this.sticks[z];
    st.id = t.identifier; st.ox = t.clientX; st.oy = t.clientY; st.x = 0; st.y = 0; st.active = true;
    showKnob(z, t.clientX, t.clientY);
  }

  _touchMove(t) {
    if (t.identifier === this._fireId) return;
    for (const z of ['left', 'right']) {
      const st = this.sticks[z];
      if (st.id === t.identifier) {
        const R = 70 * this.s.layout.size;
        let dx = t.clientX - st.ox, dy = t.clientY - st.oy;
        const len = Math.hypot(dx, dy);
        if (len > R) { dx *= R / len; dy *= R / len; }
        st.x = dx / R; st.y = dy / R;
        moveKnob(z, dx, dy);
      }
    }
  }

  _touchEnd(t) {
    if (t.identifier === this._fireId) { this.fireHeld = false; this._fireId = null; return; }
    for (const z of ['left', 'right']) {
      const st = this.sticks[z];
      if (st.id === t.identifier) { st.id = null; st.x = 0; st.y = 0; st.active = false; hideKnob(z); }
    }
  }

  setFireButton(el) { this._fireBtn = el; }

  sample() {
    const o = this.out;
    const L = this.sticks.left, R = this.sticks.right;
    // стики
    let throttle = -L.y, yaw = L.x, pitch = -R.y, roll = R.x;
    // клавиатура (добавляется, если стик не тронут)
    const k = this.keys;
    if (!L.active) {
      throttle = (k.KeyW ? 1 : 0) - (k.KeyS ? 1 : 0);
      yaw = (k.KeyD ? 1 : 0) - (k.KeyA ? 1 : 0);
    }
    if (!R.active) {
      pitch = (k.ArrowUp ? 1 : 0) - (k.ArrowDown ? 1 : 0);
      roll = (k.ArrowRight ? 1 : 0) - (k.ArrowLeft ? 1 : 0);
    }
    if (this.s.invertPitch) pitch = -pitch;

    // газ: в простом режиме 0..1 (вверх от центра), в акро — тоже 0..1 но от нижнего края
    o.throttle = this.s.mode === 'stab'
      ? clamp01(0.5 + throttle * 0.5)      // центр стика = завис
      : clamp01(0.5 + throttle * 0.5);
    o.yaw = clamp(yaw);
    o.pitch = clamp(pitch);
    o.roll = clamp(roll);
    o.fire = this.fireHeld || !!k.Space;
    return o;
  }
}

function mkStick() { return { id: null, x: 0, y: 0, ox: 0, oy: 0, active: false }; }
function clamp(v) { return Math.max(-1, Math.min(1, v)); }
function clamp01(v) { return Math.max(0, Math.min(1, v)); }

function showKnob(z, x, y) {
  const base = document.getElementById('stick-' + z);
  if (!base) return;
  base.style.display = 'block';
  base.style.left = x + 'px'; base.style.top = y + 'px';
  const knob = base.querySelector('.knob');
  knob.style.transform = 'translate(-50%,-50%)';
}
function moveKnob(z, dx, dy) {
  const base = document.getElementById('stick-' + z);
  if (!base) return;
  base.querySelector('.knob').style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
}
function hideKnob(z) {
  const base = document.getElementById('stick-' + z);
  if (base) base.style.display = 'none';
}
