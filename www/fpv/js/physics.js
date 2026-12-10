// Модель полёта FPV с учётом веса. Используется three.js-математика.
import * as THREE from 'three';
import { G } from './data.js';

const _up = new THREE.Vector3(0, 1, 0);
const _tmp = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();

export class Drone {
  constructor(drone, weapon) {
    this.spec = drone;
    this.setWeapon(weapon);
    this.pos = new THREE.Vector3(0, 6, 40);
    this.vel = new THREE.Vector3();
    this.quat = new THREE.Quaternion();
    this.rate = new THREE.Vector3();   // угловые скорости: x=тангаж, y=рысканье, z=крен
    this.batt = drone.battery;
    this.hp = drone.hp;
    this.mode = 'stab';                // 'stab' | 'acro'
    this.sens = 1;
    this.dead = false;
  }

  setWeapon(weapon) {
    this.weapon = weapon;
    // полная масса = рама + батарея + оружие
    this.mass = this.spec.frameMass + this.spec.batteryMass + (weapon ? weapon.mass : 0);
    // перегруз сверх maxPayload режет тягу и отзывчивость
    const pay = weapon ? weapon.mass : 0;
    this.over = Math.max(0, pay - this.spec.maxPayload);
  }

  reset() {
    this.pos.set(0, 6, 40); this.vel.set(0, 0, 0);
    this.quat.identity(); this.rate.set(0, 0, 0);
    this.batt = this.spec.battery; this.hp = this.spec.hp; this.dead = false;
  }

  // in: {throttle 0..1, pitch -1..1, roll -1..1, yaw -1..1}
  step(dt, input) {
    if (this.dead) return;
    const s = this.spec;
    const overK = 1 / (1 + this.over * 0.8);          // перегруз -> хуже
    const battK = this.batt > 0 ? 1 : 0.0;             // сел акб — нет тяги
    const sag = this.batt < s.battery * 0.15 ? 0.6 : 1; // просадка на остатке

    // --- вращение ---
    const agi = s.agility * overK * this.sens;
    const tgtPitch = input.pitch * agi;
    const tgtRoll = input.roll * agi;
    const tgtYaw = input.yaw * s.yawRate;

    if (this.mode === 'stab') {
      // самовыравнивание: держим целевой угол, а не скорость
      _e.setFromQuaternion(this.quat, 'YXZ');
      const maxAng = 0.6; // макс наклон ~34°
      const errP = (input.pitch * maxAng) - (-_e.x);
      const errR = (input.roll * maxAng) - (_e.z);
      this.rate.x = THREE.MathUtils.clamp(errP * 6, -agi, agi);
      this.rate.z = THREE.MathUtils.clamp(errR * 6, -agi, agi);
      this.rate.y = tgtYaw;
    } else {
      // акро: инерция зависит от массы
      const resp = 14 * overK / (0.6 + this.mass * 0.25);
      this.rate.x += (tgtPitch - this.rate.x) * Math.min(1, resp * dt);
      this.rate.z += (tgtRoll - this.rate.z) * Math.min(1, resp * dt);
      this.rate.y += (tgtYaw - this.rate.y) * Math.min(1, resp * dt);
    }

    _q.setFromEuler(new THREE.Euler(-this.rate.x * dt, this.rate.y * dt, this.rate.z * dt, 'XYZ'));
    this.quat.multiply(_q);
    this.quat.normalize();

    // --- тяга ---
    // в простом режиме центр стика = зависание (автокомпенсация веса)
    const upVec = _up.clone().applyQuaternion(this.quat); // локальная «вверх» дрона
    const maxThr = s.thrust * overK * battK * sag;
    let thr, thrInput;
    if (this.mode === 'stab') {
      // держим высоту: компенсируем вес и наклон, стик даёт набор/снижение
      const upY = Math.max(0.3, upVec.y);
      const hoverForce = (G * this.mass) / upY;
      const climb = (input.throttle - 0.5) * 2 * (s.thrust * 0.45);
      thr = Math.max(0, Math.min(maxThr, (hoverForce + climb) * battK * sag));
      thrInput = maxThr > 0 ? thr / maxThr : 0;
    } else {
      thrInput = input.throttle;
      thr = thrInput * maxThr;
    }
    const thrustVec = _tmp.copy(upVec).multiplyScalar(thr);
    // ускорение = (тяга - вес) / масса + сопротивление
    const acc = thrustVec.clone().divideScalar(this.mass);
    acc.y -= G;                                   // гравитация
    // аэродинамическое сопротивление ~ v^2
    const drag = this.vel.clone().multiplyScalar(-this.vel.length() * 0.035 / this.mass);
    acc.add(drag);

    this.vel.addScaledVector(acc, dt);
    this.pos.addScaledVector(this.vel, dt);

    // --- земля ---
    if (this.pos.y < 0.6) {
      this.pos.y = 0.6;
      if (this.vel.y < -14) this.hit(Math.min(this.hp, (-this.vel.y - 14) * 3)); // жёсткая посадка
      this.vel.y = Math.max(0, this.vel.y);
      this.vel.x *= 0.8; this.vel.z *= 0.8;
    }

    // --- батарея: расход от газа + немного на манёвры ---
    this.batt -= (thrInput * 2.6 + 0.5) * dt;
    this._lastThr = thrInput;
    if (this.batt < 0) this.batt = 0;
  }

  hit(d) {
    this.hp -= d;
    if (this.hp <= 0) { this.hp = 0; this.dead = true; }
  }

  speed() { return this.vel.length(); }
  battPct() { return this.batt / this.spec.battery; }
}
