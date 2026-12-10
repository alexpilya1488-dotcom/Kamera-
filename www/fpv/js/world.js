// Построение сцены: небо, земля, город, дорога, зелень, точки сопротивления.
import * as THREE from 'three';
import { loadModel, instance } from './assets.js';

export const CITY_Z = 24;          // линия города (куда рвётся колонна)
export const SPAWN_Z = -210;       // откуда идёт колонна
export const LANE_W = 26;          // ширина дороги

export function makeScene(quality) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x9fc6e8);
  scene.fog = new THREE.Fog(0x9fc6e8, 120, 340);

  const hemi = new THREE.HemisphereLight(0xcfe8ff, 0x4a5a3a, 0.9);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xfff2d6, 1.4);
  sun.position.set(40, 90, 30);
  if (quality !== 'low') {
    sun.castShadow = true;
    sun.shadow.mapSize.set(quality === 'high' ? 2048 : 1024, quality === 'high' ? 2048 : 1024);
    const d = 120; const c = sun.shadow.camera;
    c.left = -d; c.right = d; c.top = d; c.bottom = -d; c.near = 1; c.far = 260;
    sun.shadow.bias = -0.0005;
  }
  scene.add(sun);

  // земля
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(900, 900),
    new THREE.MeshStandardMaterial({ color: 0x6f8f4e }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  // дорога, по которой идёт колонна
  const road = new THREE.Mesh(
    new THREE.PlaneGeometry(LANE_W, 520),
    new THREE.MeshStandardMaterial({ color: 0x4a4a52 }));
  road.rotation.x = -Math.PI / 2; road.position.set(0, 0.02, -70);
  road.receiveShadow = true;
  scene.add(road);

  return { scene, sun };
}

// Город из промышленных зданий + центральный объект обороны (ядро).
export async function buildCity(scene, quality) {
  const grp = new THREE.Group(); scene.add(grp);
  const models = ['industrial/building-a.glb', 'industrial/building-c.glb',
    'industrial/building-f.glb', 'industrial/building-k.glb'];
  const loaded = {};
  for (const m of models) { try { loaded[m] = await loadModel(m); } catch {} }

  const rng = mulberry(7);
  for (let i = 0; i < 26; i++) {
    const m = models[(rng() * models.length) | 0];
    if (!loaded[m]) continue;
    const o = instance(loaded[m]);
    const s = 5 + rng() * 4;
    o.scale.setScalar(s);
    // по бокам от дороги, за линией города
    const side = rng() < 0.5 ? -1 : 1;
    o.position.set(side * (LANE_W / 2 + 6 + rng() * 60), 0, CITY_Z + rng() * 90);
    o.rotation.y = rng() * Math.PI * 2;
    setShadow(o, quality);
    grp.add(o);
  }

  // ядро обороны — водонапорная башня в центре за городом
  let core = null;
  try {
    const t = await loadModel('industrial/water-tower.glb');
    core = instance(t); core.scale.setScalar(7);
    core.position.set(0, 0, CITY_Z + 40);
    setShadow(core, quality);
    grp.add(core);
  } catch {}

  // немного зелени
  const trees = ['nature/tree_oak.glb', 'nature/tree_pineTallB.glb', 'nature/plant_bushLarge.glb'];
  const tl = {};
  for (const m of trees) { try { tl[m] = await loadModel(m); } catch {} }
  for (let i = 0; i < 40; i++) {
    const m = trees[(rng() * trees.length) | 0]; if (!tl[m]) continue;
    const o = instance(tl[m]); o.scale.setScalar(3 + rng() * 3);
    const side = rng() < 0.5 ? -1 : 1;
    o.position.set(side * (LANE_W / 2 + 20 + rng() * 120), 0, -160 + rng() * 300);
    o.rotation.y = rng() * 6; setShadow(o, quality); grp.add(o);
  }

  return { group: grp, core, corePos: core ? core.position.clone() : new THREE.Vector3(0, 0, CITY_Z + 40) };
}

function setShadow(o, quality) {
  if (quality === 'low') return;
  o.traverse((c) => { if (c.isMesh) { c.castShadow = true; c.receiveShadow = true; } });
}

export function mulberry(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
