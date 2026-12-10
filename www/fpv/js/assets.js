// Загрузка и кэш моделей (GLB) + построение процедурного дрона.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as skeletonClone } from 'three/addons/utils/SkeletonUtils.js';

const loader = new GLTFLoader();
const cache = new Map();

export function loadModel(path) {
  if (cache.has(path)) return Promise.resolve(cache.get(path));
  return new Promise((res, rej) => {
    loader.load('assets/' + path, (g) => { cache.set(path, g); res(g); },
      undefined, (e) => rej(e));
  });
}

// Клон сцены с анимациями (для персонажей сопротивления).
export function instance(gltf) {
  const obj = skeletonClone(gltf.scene);
  return obj;
}

export async function preload(paths, onProg) {
  let n = 0;
  for (const p of paths) {
    try { await loadModel(p); } catch (e) { console.warn('skip', p, e); }
    n++; onProg && onProg(n / paths.length, p);
  }
}

// --- процедурный дрон-квадрокоптер (модели FPV в наборах нет) ---
export function buildDrone(color = 0xff7a1a) {
  const g = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 0.18, 0.7),
    new THREE.MeshStandardMaterial({ color: 0x222831, metalness: 0.4, roughness: 0.6 }));
  g.add(body);
  // камера-нос
  const cam = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.16, 0.16),
    new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.4 }));
  cam.position.set(0, 0.08, -0.34); g.add(cam);
  const armMat = new THREE.MeshStandardMaterial({ color: 0x3a3f4b });
  const propMat = new THREE.MeshStandardMaterial({ color, transparent: true, opacity: 0.55 });
  g.props = [];
  const d = 0.42;
  for (const [x, z] of [[-d, -d], [d, -d], [-d, d], [d, d]]) {
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.06, 0.12), armMat);
    arm.position.set(x * 0.7, 0, z * 0.7); g.add(arm);
    const motor = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.1, 8), armMat);
    motor.position.set(x, 0.06, z); g.add(motor);
    const prop = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.02, 0.07), propMat);
    prop.position.set(x, 0.13, z); g.add(prop);
    g.props.push(prop);
  }
  g.spinProps = (dt, thr) => { for (const p of g.props) p.rotation.y += dt * (25 + thr * 60); };
  return g;
}
