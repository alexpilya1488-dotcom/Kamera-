import * as THREE from 'three';
import { DRONES, CAMERAS, WEAPONS, ENEMIES, LEVELS, G } from './data.js';
import { Drone } from './physics.js';
import { loadModel, instance, buildDrone } from './assets.js';
import { makeScene, buildCity, buildGrass, CITY_Z, SPAWN_Z, LANE_W, mulberry } from './world.js';
import * as Audio from './audio.js';

const FWD = new THREE.Vector3(0, 0, -1);
const tmpV = new THREE.Vector3(), tmpV2 = new THREE.Vector3();

export class Game {
  constructor(canvas, settings, input, ui) {
    this.canvas = canvas; this.s = settings; this.input = input; this.ui = ui;
    this.running = false; this.state = 'idle';
    this.enemies = []; this.shots = []; this.friends = []; this.fx = [];
    this._decoMixers = [];
    this.last = 0; this.beamTimer = 0;
  }

  async init() {
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: this.s.graphics !== 'low' });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, this.s.graphics === 'high' ? 2 : 1.3));
    this.renderer.shadowMap.enabled = this.s.graphics !== 'low' && this.s.shadows;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.72;
    this._resize();
    addEventListener('resize', () => this._resize());

    const { scene, sun, clouds } = makeScene(this.s.graphics);
    this.scene = scene; this.sun = sun; this.clouds = clouds;
    this.camera = new THREE.PerspectiveCamera(this._fov(), innerWidth / innerHeight, 0.3, 600);

    this.cityInfo = await buildCity(scene, this.s.graphics);
    this.corePos = this.cityInfo.corePos;
    buildGrass(scene, this.s.graphics);

    // дрон
    const dspec = DRONES.find(d => d.id === this.s.drone) || DRONES[1];
    this.wspec = WEAPONS.find(w => w.id === this.s.weapon) || WEAPONS[1];
    this.drone = new Drone(dspec, this.wspec);
    this.drone.mode = this.s.mode; this.drone.sens = this.s.sens;
    this.droneMesh = buildDrone(dspec.color);
    scene.add(this.droneMesh);

    // прелоад боевых моделей
    const pre = [...new Set(Object.values(ENEMIES).map(e => e.model))]
      .concat(['space/turret_double.glb', 'td/weapon-turret.glb', 'people/character-a.glb']);
    for (const m of pre) { try { await loadModel(m); } catch {} }

    this.beam = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineBasicMaterial({ color: this.wspec.color, transparent: true, opacity: 0.9 }));
    this.beam.visible = false; scene.add(this.beam);
  }

  _fov() { return (CAMERAS.find(c => c.id === this.s.camera) || CAMERAS[1]).fov; }
  _resize() {
    this.renderer.setSize(innerWidth, innerHeight);
    if (this.camera) { this.camera.aspect = innerWidth / innerHeight; this.camera.updateProjectionMatrix(); }
  }

  async startLevel(idx) {
    this.levelIdx = Math.max(0, Math.min(LEVELS.length - 1, idx));
    const lvl = LEVELS[this.levelIdx];
    this.clearField();
    this.drone.reset();
    this.droneMesh.position.copy(this.drone.pos);
    this.cityHP = 100;
    this.score = 0;
    this.spawnWave(lvl);
    this.buildResistance();
    this.state = 'play';
    this.running = true;
    this.input.enabled = true;
    this.last = performance.now();
    this.ui.banner(lvl.name, lvl.intro);
    requestAnimationFrame((t) => this.loop(t));
  }

  clearField() {
    for (const a of [this.enemies, this.shots, this.friends, this.fx])
      for (const o of a) o.mesh && this.scene.remove(o.mesh);
    this.enemies = []; this.shots = []; this.friends = []; this.fx = [];
    this._decoMixers = [];
  }

  spawnWave(lvl) {
    const rng = mulberry(100 + this.levelIdx);
    let order = 0;
    for (const [type, count] of lvl.wave) {
      for (let i = 0; i < count; i++) {
        const lane = (rng() - 0.5) * (LANE_W - 6);
        const z = SPAWN_Z - order * 10 - rng() * 20;
        this.enemies.push(new Enemy(type, new THREE.Vector3(lane, 0, z), this));
        order++;
      }
    }
    this.totalEnemies = this.enemies.length;
  }

  buildResistance() {
    // наземные турели сопротивления на линии города + бойцы (антураж)
    const spots = [[-LANE_W / 2 - 4, CITY_Z + 2], [LANE_W / 2 + 4, CITY_Z + 2],
      [-LANE_W / 2 - 10, CITY_Z + 10], [LANE_W / 2 + 10, CITY_Z + 10]];
    for (const [x, z] of spots) {
      this.friends.push(new Friendly(new THREE.Vector3(x, 0, z), this));
    }
    // бойцы сопротивления — защитники города (в синей форме, лицом к врагу)
    loadModel('people/character-h.glb').then(g => {
      for (let i = 0; i < 8; i++) {
        const o = instance(g); const s = 2.4; o.scale.setScalar(s);
        o.position.set((Math.random() - 0.5) * 50, s, CITY_Z + 4 + Math.random() * 18);
        o.rotation.y = 0; tint(o, 0x24405e, 0.72);
        if (this.s.graphics !== 'low') o.traverse(c => { if (c.isMesh) c.castShadow = true; });
        if (g.animations && g.animations.length) {
          const clip = g.animations.find(a => /idle/i.test(a.name)) || g.animations[0];
          const mx = new THREE.AnimationMixer(o); mx.clipAction(clip).play();
          mx.update(Math.random() * 2); this._decoMixers.push(mx);
        }
        this.scene.add(o);
      }
    }).catch(() => {});
  }

  // ---- боевой цикл ----
  loop(t) {
    if (!this.running) return;
    let dt = (t - this.last) / 1000; this.last = t;
    dt = Math.min(dt, 0.05);
    if (this.state === 'play') this.update(dt);
    this.render();
    requestAnimationFrame((tt) => this.loop(tt));
  }

  update(dt) {
    const inp = this.input.sample();

    // детекция: пока жив сканер — колонна точно наводится на игрока
    this.scannerAlive = this.enemies.some(e => e.type === 'scanner' && !e.dead);

    this.drone.step(dt, inp);
    this.droneMesh.position.copy(this.drone.pos);
    this.droneMesh.quaternion.copy(this.drone.quat);
    this.droneMesh.spinProps(dt, inp.throttle);

    this.handleWeapon(dt, inp);

    for (const e of this.enemies) e.update(dt);
    for (const f of this.friends) f.update(dt);
    for (const mx of this._decoMixers) mx.update(dt);
    this.updateShots(dt);
    this.updateFx(dt);

    Audio.updateEngine(inp.throttle, this.drone.speed());

    // лёгкий дрейф облаков
    if (this.clouds) { this.clouds.position.x += dt * 1.6; if (this.clouds.position.x > 300) this.clouds.position.x -= 600; }

    this.updateCamera();
    this.checkEnd();
    this.ui.hud(this);
  }

  updateCamera() {
    // FPV: камера в носу дрона, наклон вверх как у реального FPV
    const cam = CAMERAS.find(c => c.id === this.s.camera) || CAMERAS[1];
    const tilt = THREE.MathUtils.degToRad(cam.tilt);
    const q = this.drone.quat.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), tilt));
    this.camera.quaternion.copy(q);
    const nose = tmpV.set(0, 0.12, -0.2).applyQuaternion(this.drone.quat).add(this.drone.pos);
    this.camera.position.copy(nose);
  }

  handleWeapon(dt, inp) {
    const w = this.wspec;
    this.beam.visible = false;
    if (w.kind === 'beam') {
      if (inp.fire && this.drone.batt > 0) {
        this.drone.batt = Math.max(0, this.drone.batt - w.energy * dt);
        this.fireBeam(dt, w);
      }
      return;
    }
    this.cool = (this.cool || 0) - dt;
    if (inp.fire && this.cool <= 0 && this.drone.batt > 0) {
      this.cool = 1 / w.rof;
      this.drone.batt = Math.max(0, this.drone.batt - w.energy);
      this.spawnShot(w);
      if (w.kind === 'rocket') Audio.play('rocket', 0.55, 1);
      else if (w.kind === 'emp') Audio.play('emp', 0.6, 1);
      else Audio.playGun(0.6);   // автопушка — как очередь
    }
  }

  fireBeam(dt, w) {
    const dir = FWD.clone().applyQuaternion(this.drone.quat).normalize();
    const origin = this.drone.pos.clone();
    let best = null, bestT = Infinity, bestPart = 'core';
    for (const e of this.enemies) {
      if (e.dead) continue;
      const to = tmpV.copy(e.coreWorld()).sub(origin);
      const proj = to.dot(dir);
      if (proj < 0 || proj > w.range) continue;
      const perp = tmpV2.copy(dir).multiplyScalar(proj).sub(to).length();
      if (perp < e.radius && proj < bestT) {
        bestT = proj; best = e;
        bestPart = e.turretHitAt(origin.clone().addScaledVector(dir, proj));
      }
    }
    const end = origin.clone().addScaledVector(dir, best ? bestT : w.range);
    this.beam.geometry.setFromPoints([origin, end]);
    this.beam.material.color.setHex(w.color);
    this.beam.visible = true;
    if (best) { this.damage(best, w.dps * dt, bestPart, end); if (Math.random() < dt * 8) Audio.play('hit', 0.3, 1.4); }
  }

  spawnShot(w) {
    const dir = FWD.clone().applyQuaternion(this.drone.quat).normalize();
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(w.kind === 'rocket' ? 0.3 : 0.2, 8, 8),
      new THREE.MeshBasicMaterial({ color: w.color }));
    mesh.position.copy(this.drone.pos).addScaledVector(dir, 0.6);
    this.scene.add(mesh);
    this.shots.push({ mesh, pos: mesh.position.clone(), vel: dir.multiplyScalar(w.speed),
      life: w.range / w.speed + 0.2, dmg: w.damage, splash: w.splash || 0, kind: w.kind,
      color: w.color, from: 'player' });
  }

  enemyShot(from, target, dmg, speed, color) {
    const dir = target.clone().sub(from).normalize();
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.25, 6, 6),
      new THREE.MeshBasicMaterial({ color }));
    mesh.position.copy(from); this.scene.add(mesh);
    this.shots.push({ mesh, pos: mesh.position.clone(), vel: dir.multiplyScalar(speed),
      life: 4, dmg, splash: 0, kind: 'enemyBolt', color, from: 'enemy' });
  }

  updateShots(dt) {
    for (let i = this.shots.length - 1; i >= 0; i--) {
      const s = this.shots[i];
      s.pos.addScaledVector(s.vel, dt); s.mesh.position.copy(s.pos); s.life -= dt;
      let gone = s.life <= 0 || s.pos.y < 0.2;

      if (s.from === 'player') {
        for (const e of this.enemies) {
          if (e.dead) continue;
          if (s.pos.distanceTo(e.coreWorld()) < e.radius + 0.4) {
            const part = e.turretHitAt(s.pos);
            if (s.splash) this.splash(s.pos, s.splash, s.dmg, s.kind);
            else this.damage(e, s.dmg, part, s.pos);
            if (s.kind === 'emp') this.empBurst(s.pos, s.splash || 8);
            this.boom(s.pos, s.kind === 'rocket' ? 1.4 : 0.6);
            gone = true; break;
          }
        }
      } else {
        if (s.pos.distanceTo(this.drone.pos) < 1.1 && !this.drone.dead) {
          this.drone.hit(s.dmg); this.boom(s.pos, 0.5); Audio.play('hitHard', 0.5, 1); gone = true;
          this.ui.flashDamage();
        }
      }
      if (gone) { this.scene.remove(s.mesh); this.shots.splice(i, 1); }
    }
  }

  splash(center, r, dmg, kind) {
    for (const e of this.enemies) {
      if (e.dead) continue;
      const d = center.distanceTo(e.coreWorld());
      if (d < r + e.radius) {
        const f = 1 - d / (r + e.radius);
        this.damage(e, dmg * f, e.turretHitAt(center), center);
      }
    }
  }

  empBurst(center, r) {
    for (const e of this.enemies) {
      if (e.dead) continue;
      if (center.distanceTo(e.coreWorld()) < r + e.radius) e.emp = 5; // глушим электронику на 5с
    }
    this.ui.toast('ЭМИ: электроника колонны заглушена');
  }

  damage(e, dmg, part, at) {
    // щит: пока жив генератор щита рядом — урон по ядру режется
    if (part === 'core' && e.shielded) dmg *= 0.3;
    if (part === 'turret' && e.turret && !e.turret.dead) {
      e.turret.hp -= dmg;
      if (e.turret.hp <= 0) { e.turret.dead = true; e.disableTurret(); this.boom(at, 0.8);
        this.ui.toast(e.spec.name + ': турель уничтожена'); this.score += 5; }
      return;
    }
    e.hp -= dmg;
    if (e.hp <= 0 && !e.dead) this.killEnemy(e);
  }

  killEnemy(e) {
    e.dead = true;
    if (e.mixer) { e.mixer.stopAllAction(); e.mixer = null; }
    if (e.spec.infantry) {
      // пехота не взрывается — короткий удар и падение
      this.boom(e.coreWorld(), 0.5);
      Audio.play('hitHard', 0.4, 1);
      if (e.mesh) e.mesh.rotation.z = Math.PI / 2;        // упал
      const m = e.mesh;
      setTimeout(() => { if (m) this.scene.remove(m); }, 600);
    } else {
      this.boom(e.coreWorld(), e.spec.boss ? 3 : e.spec.weak === 'dish' ? 1.6 : 1.2);
      Audio.play(e.spec.boss ? 'boomBig' : 'boom', e.spec.boss ? 1 : 0.7, 1);
      this.scene.remove(e.mesh);
    }
    this.score += e.spec.reward;
    if (e.spec.weak === 'dish') this.ui.toast('РЛС сбита — колонна потеряла наводку');
    if (e.type === 'shield') this.ui.toast('Генератор щита уничтожен — щиты сняты');
  }

  boom(pos, size) {
    const m = new THREE.Mesh(new THREE.SphereGeometry(size, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0xffb13a, transparent: true, opacity: 0.9 }));
    m.position.copy(pos); this.scene.add(m);
    this.fx.push({ mesh: m, t: 0, size });
  }

  updateFx(dt) {
    for (let i = this.fx.length - 1; i >= 0; i--) {
      const f = this.fx[i]; f.t += dt;
      const k = f.t / 0.35;
      f.mesh.scale.setScalar(1 + k * 2.2);
      f.mesh.material.opacity = Math.max(0, 0.9 * (1 - k));
      if (k >= 1) { this.scene.remove(f.mesh); this.fx.splice(i, 1); }
    }
  }

  checkEnd() {
    if (this.drone.dead) return this.end(false, 'Дрон уничтожен');
    if (this.cityHP <= 0) return this.end(false, 'Город прорван');
    const alive = this.enemies.filter(e => !e.dead && !e.breached).length;
    if (alive === 0) {
      const breached = this.enemies.filter(e => e.breached).length;
      if (breached === 0 || this.cityHP > 0) return this.end(true, '');
    }
  }

  end(win, reason) {
    if (this.state === 'over') return;
    this.state = 'over'; this.running = false; this.input.enabled = false;
    Audio.stopEngine();
    if (win) {
      this.s.progress = Math.max(this.s.progress, this.levelIdx + 1);
      this.ui.win(this, this.levelIdx + 1 < LEVELS.length);
    } else this.ui.lose(this, reason);
  }

  render() { this.renderer.render(this.scene, this.camera); }
}

// ===================== ВРАГ =====================
class Enemy {
  constructor(type, pos, game) {
    this.type = type; this.spec = ENEMIES[type]; this.game = game;
    this.hp = this.spec.hp; this.pos = pos.clone(); this.dead = false; this.breached = false;
    this.emp = 0; this.shielded = false; this.cool = Math.random() * 2;
    this.radius = this.spec.infantry ? this.spec.scale * 0.7 : this.spec.scale * 0.9;
    // у персонажей origin на макушке — приподнимаем, чтобы стояли на земле
    if (this.spec.infantry) this.pos.y = this.spec.scale;
    this.build();
  }
  build() {
    loadModel(this.spec.model).then(g => {
      this.mesh = instance(g); this.mesh.scale.setScalar(this.spec.scale);
      this.mesh.position.copy(this.pos);
      tint(this.mesh, this.spec.color, this.spec.infantry ? 0.72 : 0.5);
      if (this.game.s.graphics !== 'low') this.mesh.traverse(c => { if (c.isMesh) c.castShadow = true; });
      // пехота — марш (анимация ходьбы)
      if (this.spec.infantry && g.animations && g.animations.length) {
        const clip = g.animations.find(a => /walk/i.test(a.name)) || g.animations[0];
        if (clip) {
          this.mixer = new THREE.AnimationMixer(this.mesh);
          const act = this.mixer.clipAction(clip);
          act.time = Math.random() * clip.duration; // разнобой в ногу
          act.play();
        }
      }
      // турель сверху (вымышленная) для машин
      if (this.spec.turret) {
        loadModel('space/turret_double.glb').then(tg => {
          this.turretMesh = instance(tg);
          this.turretMesh.scale.setScalar(this.spec.scale * 0.7);
          this.turretMesh.position.y = this.spec.scale * 0.9;
          this.mesh.add(this.turretMesh);
          this.turret = { hp: this.spec.turret === 'heavy' ? 45 : 25, dead: false };
        }).catch(() => {});
      }
      this.game.scene.add(this.mesh);
    }).catch(() => {});
  }
  coreWorld() { return this.mesh ? this.mesh.position : this.pos; }
  // попадание выше корпуса = по турели (уязвимое место)
  turretHitAt(p) {
    if (this.turret && !this.turret.dead && p.y > this.pos.y + this.spec.scale * 0.6) return 'turret';
    return 'core';
  }
  disableTurret() { if (this.turretMesh) this.turretMesh.visible = false; }

  update(dt) {
    if (this.dead || !this.mesh) return;
    if (this.mixer) this.mixer.update(dt);
    if (this.emp > 0) this.emp -= dt;
    // щит от генератора
    this.shielded = false;
    if (this.type !== 'shield') {
      for (const g of this.game.enemies) {
        if (g.type === 'shield' && !g.dead && g.coreWorld().distanceTo(this.pos) < (g.spec.aura || 0)) {
          this.shielded = true; break;
        }
      }
    }
    // движение к ядру города
    const target = this.game.corePos;
    const dir = tmpV.copy(target).sub(this.pos); dir.y = 0;
    const dist = dir.length(); dir.normalize();
    const spd = this.spec.speed * (this.emp > 0 ? 0.3 : 1);
    this.pos.addScaledVector(dir, spd * dt);
    this.mesh.position.copy(this.pos);
    this.mesh.rotation.y = Math.atan2(dir.x, dir.z);
    if (this.type === 'scanner' && this.mesh.children[0]) this.mesh.rotation.y += 0; // тарелка вращается ниже
    if (this.spec.weak === 'dish') this.mesh.rotation.y += dt * 1.2; // сканер крутится

    // прорыв к городу
    if (this.pos.z > CITY_Z) {
      this.breached = true; this.dead = true;
      this.game.cityHP -= this.spec.boss ? 60 : this.spec.infantry ? 5 : this.spec.turret === 'heavy' ? 20 : 12;
      this.game.boom(this.pos, this.spec.infantry ? 0.7 : 1.4);
      Audio.play(this.spec.infantry ? 'boom' : 'boomBig', 0.5, 1);
      this.game.scene.remove(this.mesh);
      this.game.ui.flashDamage();
      return;
    }
    // огонь по игроку: турель машины
    if (this.turret && !this.turret.dead && this.emp <= 0) {
      this.cool -= dt;
      const detected = this.game.scannerAlive || this.game.drone.pos.distanceTo(this.pos) < 70;
      if (detected && this.cool <= 0) {
        this.cool = this.spec.turret === 'heavy' ? 1.3 : 1.8;
        const muzzle = this.pos.clone(); muzzle.y += this.spec.scale;
        const aim = this.game.drone.pos.clone();
        const spread = this.game.scannerAlive ? 1.2 : 4;
        aim.x += (Math.random() - 0.5) * spread; aim.y += (Math.random() - 0.5) * spread;
        aim.z += (Math.random() - 0.5) * spread;
        this.game.enemyShot(muzzle, aim, this.spec.turret === 'heavy' ? 14 : 8, 55, 0xff5533);
      }
    }
    // огонь по игроку: винтовка штурмовика
    if (this.spec.rifle && this.emp <= 0) {
      this.cool -= dt;
      const d = this.game.drone.pos.distanceTo(this.pos);
      const detected = (this.game.scannerAlive || d < 55) && d < 90;
      if (detected && this.cool <= 0) {
        this.cool = 1.4 + Math.random() * 0.8;
        const muzzle = this.pos.clone(); muzzle.y += this.spec.scale * 0.8;
        const aim = this.game.drone.pos.clone();
        const spread = this.game.scannerAlive ? 2.5 : 5;
        aim.x += (Math.random() - 0.5) * spread; aim.y += (Math.random() - 0.5) * spread;
        aim.z += (Math.random() - 0.5) * spread;
        this.game.enemyShot(muzzle, aim, 6, 60, 0xffe27a);
        Audio.playGun(0.25);
      }
    }
  }
}

// ===================== СОПРОТИВЛЕНИЕ =====================
class Friendly {
  constructor(pos, game) {
    this.pos = pos.clone(); this.game = game; this.cool = Math.random(); this.hp = 80; this.dead = false;
    loadModel('td/weapon-turret.glb').then(g => {
      this.mesh = instance(g); this.mesh.scale.setScalar(5); this.mesh.position.copy(this.pos);
      tint(this.mesh, 0x3a7a3a);
      if (game.s.graphics !== 'low') this.mesh.traverse(c => { if (c.isMesh) c.castShadow = true; });
      game.scene.add(this.mesh);
    }).catch(() => {});
  }
  update(dt) {
    if (!this.mesh || this.dead) return;
    this.cool -= dt;
    // цель — ближайший живой враг в радиусе
    let best = null, bd = 90;
    for (const e of this.game.enemies) {
      if (e.dead) continue;
      const d = e.coreWorld().distanceTo(this.pos);
      if (d < bd) { bd = d; best = e; }
    }
    if (best) {
      const dir = tmpV.copy(best.coreWorld()).sub(this.pos);
      this.mesh.rotation.y = Math.atan2(dir.x, dir.z);
      if (this.cool <= 0) {
        this.cool = 1.4;
        const from = this.pos.clone(); from.y += 2.2;
        this.game.enemyFriendlyShot(from, best);
      }
    }
  }
}

function tint(obj, hex, amount = 0.45) {
  const c = new THREE.Color(hex);
  obj.traverse(o => {
    if (o.isMesh && o.material) {
      o.material = o.material.clone();
      if (o.material.color) o.material.color.lerp(c, amount);
    }
  });
}

// выстрел дружественной турели по врагу (добавляем метод в Game через прототип)
Game.prototype.enemyFriendlyShot = function (from, enemy) {
  const dir = enemy.coreWorld().clone().sub(from).normalize();
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.3, 6, 6),
    new THREE.MeshBasicMaterial({ color: 0x66ff66 }));
  mesh.position.copy(from); this.scene.add(mesh);
  this.shots.push({ mesh, pos: mesh.position.clone(), vel: dir.multiplyScalar(80),
    life: 2.5, dmg: 18, splash: 0, kind: 'friend', color: 0x66ff66, from: 'player' });
  Audio.play('shot', 0.25, 0.8);
};
