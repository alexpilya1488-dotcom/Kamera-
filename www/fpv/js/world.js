// Построение сцены: небо, земля, город, дорога, зелень, точки сопротивления.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Sky } from 'three/addons/Sky.js';
import { loadModel, instance } from './assets.js';

export const CITY_Z = 24;          // линия города (куда рвётся колонна)
export const SPAWN_Z = -210;       // откуда идёт колонна
export const LANE_W = 26;          // ширина дороги

export function makeScene(quality) {
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xbcd6ec, 160, 420);

  // --- атмосферное небо с солнцем ---
  const sky = new Sky();
  sky.scale.setScalar(6000);
  const u = sky.material.uniforms;
  u.turbidity.value = 5;
  u.rayleigh.value = 2.2;
  u.mieCoefficient.value = 0.005;
  u.mieDirectionalG.value = 0.86;
  const elevation = 24, azimuth = 150;
  const phi = THREE.MathUtils.degToRad(90 - elevation);
  const theta = THREE.MathUtils.degToRad(azimuth);
  const sunDir = new THREE.Vector3().setFromSphericalCoords(1, phi, theta);
  u.sunPosition.value.copy(sunDir);
  scene.add(sky);
  // цвет тумана под горизонт
  scene.fog.color.setHSL(0.6, 0.45, 0.82);

  // облака
  const clouds = makeClouds(quality);
  scene.add(clouds);

  const hemi = new THREE.HemisphereLight(0xdcecff, 0x4a5a3a, 0.75);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xfff2d6, 1.5);
  sun.position.copy(sunDir).multiplyScalar(120);
  if (quality !== 'low') {
    sun.castShadow = true;
    sun.shadow.mapSize.set(quality === 'high' ? 2048 : 1024, quality === 'high' ? 2048 : 1024);
    const d = 120; const c = sun.shadow.camera;
    c.left = -d; c.right = d; c.top = d; c.bottom = -d; c.near = 1; c.far = 260;
    sun.shadow.bias = -0.0005;
  }
  scene.add(sun);

  // земля с лёгкой текстурой травы
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(900, 900),
    new THREE.MeshStandardMaterial({ map: grassTexture(), color: 0xffffff }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  // --- структурная дорога: асфальт с разметкой, обочины и бордюры ---
  const roadGrp = new THREE.Group();
  const roadLen = 540;
  const asphalt = new THREE.Mesh(
    new THREE.PlaneGeometry(LANE_W, roadLen),
    new THREE.MeshStandardMaterial({ map: roadTexture(roadLen), roughness: 0.95 }));
  asphalt.rotation.x = -Math.PI / 2; asphalt.position.set(0, 0.03, -70);
  asphalt.receiveShadow = true; roadGrp.add(asphalt);
  // гравийные обочины
  for (const sx of [-1, 1]) {
    const sh = new THREE.Mesh(new THREE.PlaneGeometry(6, roadLen),
      new THREE.MeshStandardMaterial({ color: 0x8a8370, roughness: 1 }));
    sh.rotation.x = -Math.PI / 2; sh.position.set(sx * (LANE_W / 2 + 3), 0.025, -70);
    sh.receiveShadow = true; roadGrp.add(sh);
    // бордюр
    const kerb = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, roadLen),
      new THREE.MeshStandardMaterial({ color: 0xcfd3da }));
    kerb.position.set(sx * (LANE_W / 2 + 0.3), 0.25, -70);
    kerb.castShadow = kerb.receiveShadow = true; roadGrp.add(kerb);
  }
  scene.add(roadGrp);

  return { scene, sun, clouds };
}

// Пухлые облака из мягких спрайтов.
function makeClouds(quality) {
  const grp = new THREE.Group();
  if (quality === 'low') return grp;
  const tex = cloudTexture();
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0.9, depthWrite: false, fog: false, toneMapped: false });
  const n = quality === 'high' ? 16 : 10;
  const rng = mulberry(9);
  for (let i = 0; i < n; i++) {
    const s = new THREE.Sprite(mat.clone());
    const size = 90 + rng() * 140;
    s.scale.set(size, size * (0.45 + rng() * 0.18), 1);
    s.position.set((rng() - 0.5) * 900, 170 + rng() * 140, (rng() - 0.5) * 900);
    s.material.opacity = 0.78 + rng() * 0.22;
    grp.add(s);
  }
  return grp;
}

function cloudTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 256;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 256, 256);
  // несколько мягких белых клубов
  for (let i = 0; i < 14; i++) {
    const x = 60 + Math.random() * 136, y = 90 + Math.random() * 76;
    const r = 30 + Math.random() * 50;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, 'rgba(255,255,255,0.95)');
    grad.addColorStop(0.6, 'rgba(255,255,255,0.5)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill();
  }
  const t = new THREE.CanvasTexture(c); return t;
}

// Текстура асфальта с осевой разметкой и краевыми линиями.
function roadTexture(len) {
  const c = document.createElement('canvas'); c.width = 128; c.height = 1024;
  const g = c.getContext('2d');
  g.fillStyle = '#41434c'; g.fillRect(0, 0, 128, 1024);
  // шум-крапинки
  for (let i = 0; i < 1400; i++) {
    g.fillStyle = Math.random() < 0.5 ? '#3a3c45' : '#4a4c56';
    g.fillRect(Math.random() * 128, Math.random() * 1024, 2, 2);
  }
  // краевые сплошные линии
  g.fillStyle = '#d9dbe0'; g.fillRect(10, 0, 5, 1024); g.fillRect(113, 0, 5, 1024);
  // осевая прерывистая
  g.fillStyle = '#e9c13a';
  for (let y = 0; y < 1024; y += 70) g.fillRect(61, y, 6, 40);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(1, len / 26);
  t.anisotropy = 8; return t;
}

// Текстура травяного покрова (мелкая пятнистость).
function grassTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#6f8f4e'; g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 6000; i++) {
    const s = ['#5f8042', '#7a9a55', '#688a46', '#82a05c'][(Math.random() * 4) | 0];
    g.fillStyle = s; g.fillRect(Math.random() * 256, Math.random() * 256, 3, 3);
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(60, 60); return t;
}

// Торчащая трава: тысячи кустиков-лезвий через InstancedMesh.
export function buildGrass(scene, quality) {
  const n = quality === 'low' ? 0 : quality === 'med' ? 2600 : 5200;
  if (!n) return;
  // один кустик = три скрещённых лезвия
  const blades = [];
  for (let k = 0; k < 3; k++) {
    const b = new THREE.PlaneGeometry(0.5, 1.4, 1, 2);
    // сузить верх в «лезвие» и поднять от земли
    const p = b.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const y = p.getY(i);
      const taper = (y + 0.7) / 1.4; // 0 низ .. 1 верх
      p.setX(i, p.getX(i) * (1 - taper * 0.8));
    }
    b.translate(0, 0.7, 0);
    b.rotateY((k / 3) * Math.PI);
    blades.push(b);
  }
  const geo = mergeGeometries(blades);
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, side: THREE.DoubleSide,
    roughness: 1, metalness: 0 });
  const mesh = new THREE.InstancedMesh(geo, mat, n);
  mesh.castShadow = false; mesh.receiveShadow = false;
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), pos = new THREE.Vector3();
  const col = new THREE.Color();
  const rng = mulberry(42);
  let placed = 0;
  for (let i = 0; i < n; i++) {
    // полоса вдоль коридора, но не на асфальте
    let x = (rng() - 0.5) * 260;
    if (Math.abs(x) < LANE_W / 2 + 2) x += (x < 0 ? -1 : 1) * (LANE_W / 2 + 4);
    const z = -200 + rng() * 320;
    pos.set(x, 0, z);
    q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rng() * Math.PI);
    const h = 0.7 + rng() * 0.9;
    s.set(0.8 + rng() * 0.6, h, 0.8 + rng() * 0.6);
    m.compose(pos, q, s);
    mesh.setMatrixAt(placed, m);
    col.setHSL(0.26 + rng() * 0.05, 0.45 + rng() * 0.2, 0.32 + rng() * 0.12);
    mesh.setColorAt(placed, col);
    placed++;
  }
  mesh.count = placed;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  scene.add(mesh);
  return mesh;
}

// Небольшой аккуратный городок из нормальных моделей + центральное ядро.
export async function buildCity(scene, quality) {
  const grp = new THREE.Group(); scene.add(grp);
  const houses = ['town/building-type-a.glb', 'town/building-type-b.glb', 'town/building-type-e.glb',
    'town/building-type-g.glb', 'town/building-type-k.glb', 'town/building-type-m.glb',
    'town/building-type-q.glb', 'town/building-type-s.glb'];
  const shops = ['town/building-a.glb', 'town/building-c.glb', 'town/building-f.glb'];
  const extras = ['town/tree-small.glb', 'town/tree-large.glb', 'town/fence.glb', 'town/planter.glb'];
  const loaded = {};
  for (const m of [...houses, ...shops, ...extras]) { try { loaded[m] = await loadModel(m); } catch {} }

  const rng = mulberry(7);
  const CORE_Z = CITY_Z + 34;
  // домики аккуратными рядами по обе стороны от площади с ядром
  const place = (m, x, z, s, ry) => {
    if (!loaded[m]) return;
    const o = instance(loaded[m]); o.scale.setScalar(s);
    o.position.set(x, 0, z); o.rotation.y = ry;
    setShadow(o, quality); grp.add(o);
  };
  for (let row = 0; row < 3; row++) {
    const z = CITY_Z + 6 + row * 13;
    for (let col = 0; col < 4; col++) {
      // по две группы домов слева и справа от дороги
      for (const side of [-1, 1]) {
        const x = side * (LANE_W / 2 + 10 + col * 13);
        const m = (col === 0 && row === 1) ? shops[(rng() * shops.length) | 0] : houses[(rng() * houses.length) | 0];
        place(m, x, z, 6.5 + rng() * 1.5, side < 0 ? Math.PI / 2 : -Math.PI / 2);
        // палисадник: дерево/клумба перед домом
        if (rng() < 0.5) place(extras[(rng() * 2) | 0], x - side * 5, z + 4, 3 + rng() * 2, rng() * 6);
      }
    }
  }
  // заборчики вдоль площади
  for (let z = CITY_Z + 2; z < CORE_Z; z += 4) {
    for (const side of [-1, 1]) place('town/fence.glb', side * (LANE_W / 2 + 4), z, 5, Math.PI / 2);
  }

  // ядро обороны — высотка в центре площади за городом
  let core = null;
  try {
    const t = await loadModel('town/core-tower.glb');
    core = instance(t); core.scale.setScalar(8);
    core.position.set(0, 0, CORE_Z);
    setShadow(core, quality);
    grp.add(core);
  } catch {}

  // много деревьев — рощами вдоль всего коридора
  const trees = ['nature/tree_oak.glb', 'nature/tree_default.glb', 'nature/tree_detailed.glb',
    'nature/tree_pineTallB.glb', 'nature/tree_pineDefaultA.glb'];
  const bushes = ['nature/plant_bushLarge.glb'];
  const rocks = ['nature/rock_largeA.glb', 'nature/rock_largeC.glb', 'nature/rock_smallA.glb'];
  const tl = {};
  for (const m of [...trees, ...bushes, ...rocks]) { try { tl[m] = await loadModel(m); } catch {} }
  const treeCount = quality === 'low' ? 60 : quality === 'med' ? 120 : 190;
  // рощи-кластеры
  const clusters = 22;
  for (let c = 0; c < clusters; c++) {
    const side = rng() < 0.5 ? -1 : 1;
    const cx = side * (LANE_W / 2 + 16 + rng() * 150);
    const cz = -210 + rng() * 350;
    const per = Math.ceil(treeCount / clusters);
    for (let i = 0; i < per; i++) {
      const m = trees[(rng() * trees.length) | 0]; if (!tl[m]) continue;
      const o = instance(tl[m]); o.scale.setScalar(2.6 + rng() * 3.4);
      let x = cx + (rng() - 0.5) * 46, z = cz + (rng() - 0.5) * 46;
      if (Math.abs(x) < LANE_W / 2 + 6) x += (x < 0 ? -1 : 1) * (LANE_W / 2 + 10);
      o.position.set(x, 0, z); o.rotation.y = rng() * 6;
      setShadow(o, quality); grp.add(o);
    }
  }
  // кусты и камни вразброс
  for (let i = 0; i < treeCount / 2; i++) {
    const pool = rng() < 0.6 ? bushes : rocks;
    const m = pool[(rng() * pool.length) | 0]; if (!tl[m]) continue;
    const o = instance(tl[m]); o.scale.setScalar(pool === bushes ? 2 + rng() * 2.5 : 2.5 + rng() * 4);
    let x = (rng() - 0.5) * 300; const z = -210 + rng() * 360;
    if (Math.abs(x) < LANE_W / 2 + 4) x += (x < 0 ? -1 : 1) * (LANE_W / 2 + 8);
    o.position.set(x, 0, z); o.rotation.y = rng() * 6;
    setShadow(o, quality); grp.add(o);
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
