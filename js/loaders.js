import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { ColladaLoader } from 'three/addons/loaders/ColladaLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { PCDLoader } from 'three/addons/loaders/PCDLoader.js';
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js';
import { SPLATLoader } from 'three/addons/loaders/SPLATLoader.js';
import { SPZLoader } from 'three/addons/loaders/SPZLoader.js';
import { GaussianSplatPLYLoader } from 'three/addons/loaders/GaussianSplatPLYLoader.js';

export const MODEL_EXT = ['glb', 'gltf', 'vrm', 'fbx', 'obj', 'stl', 'dae', '3mf', 'ply'];
export const CLOUD_EXT = ['pcd', 'las', 'xyz', 'pts', 'txt', 'splat', 'spz'];
export const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp'];
export const VIDEO_EXT = ['mp4', 'webm', 'mov', 'm4v'];
const PRIMARY = [...MODEL_EXT, ...CLOUD_EXT];

export const ext = (name) => (name.split('.').pop() || '').toLowerCase();
const base = (u) => decodeURIComponent(u.split(/[\\/]/).pop().split('?')[0]).toLowerCase();

/** Выбирает главный файл среди выбранных (остальные — текстуры, .mtl, .bin). */
export function pickPrimary(files) {
  for (const e of PRIMARY) {
    const f = files.find((x) => ext(x.name) === e);
    if (f) return f;
  }
  return null;
}

/**
 * Загружает модель или облако точек.
 * @returns {Promise<{object: THREE.Object3D, animations: THREE.AnimationClip[], kind: 'model'|'points', upAxis: 'y'|'z', note?: string}>}
 */
export async function loadModel(files, renderer) {
  const primary = pickPrimary(files);
  if (!primary) throw new Error('Не нашёл 3D-файл среди выбранных');
  const urls = new Map();
  const objectURLs = [];
  for (const f of files) {
    const u = URL.createObjectURL(f);
    objectURLs.push(u);
    urls.set(f.name.toLowerCase(), u);
  }
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((url) => {
    if (url.startsWith('data:')) return url;
    const hit = urls.get(base(url));
    if (hit) return hit;
    return url;
  });
  const primaryURL = urls.get(primary.name.toLowerCase());
  const e = ext(primary.name);
  try {
    return await loadByExt(e, primary, primaryURL, files, manager, renderer);
  } finally {
    // Текстуры к этому моменту уже прочитаны.
    setTimeout(() => objectURLs.forEach((u) => URL.revokeObjectURL(u)), 30000);
  }
}

async function loadByExt(e, file, url, files, manager, renderer) {
  switch (e) {
    case 'glb':
    case 'gltf':
    case 'vrm': {
      const loader = new GLTFLoader(manager);
      // VRM (персонажи из VRoid и т. п.): материалы MToon, «живые» волосы и одежда.
      const vrmLib = e === 'vrm' ? await import('@pixiv/three-vrm') : null;
      if (vrmLib) loader.register((parser) => new vrmLib.VRMLoaderPlugin(parser));
      const draco = new DRACOLoader(manager);
      draco.setDecoderPath(new URL('../vendor/three/addons/libs/draco/gltf/', import.meta.url).href);
      loader.setDRACOLoader(draco);
      const ktx2 = new KTX2Loader(manager);
      ktx2.setTranscoderPath(new URL('../vendor/three/addons/libs/basis/', import.meta.url).href);
      ktx2.detectSupport(renderer);
      loader.setKTX2Loader(ktx2);
      loader.setMeshoptDecoder(MeshoptDecoder);
      const gltf = await loader.loadAsync(url);
      draco.dispose();
      const vrm = gltf.userData.vrm;
      if (vrm) {
        vrmLib.VRMUtils.rotateVRM0(vrm);
        vrm.scene.traverse((o) => { o.frustumCulled = false; });
        return { object: vrm.scene, animations: gltf.animations || [], kind: 'model', upAxis: 'y', update: (dt) => vrm.update(dt), vrm };
      }
      return { object: gltf.scene, animations: gltf.animations || [], kind: 'model', upAxis: 'y' };
    }
    case 'obj': {
      const loader = new OBJLoader(manager);
      const mtlFile = files.find((f) => ext(f.name) === 'mtl');
      let note;
      if (mtlFile) {
        const mtl = new MTLLoader(manager).parse(await mtlFile.text(), '');
        mtl.preload();
        loader.setMaterials(mtl);
      }
      const object = loader.parse(await file.text());
      if (!mtlFile) {
        let hasLib = false;
        object.traverse((o) => { if (o.isMesh) { o.material = new THREE.MeshStandardMaterial({ color: 0xcfc8bb, roughness: 0.7 }); } });
        if (/^mtllib /m.test(await file.slice(0, 200000).text())) hasLib = true;
        if (hasLib) note = 'Файл ссылается на .mtl — выберите его вместе с .obj, чтобы увидеть материалы.';
      }
      upgradeMaterials(object);
      return { object, animations: [], kind: 'model', upAxis: 'y', note };
    }
    case 'stl': {
      const geo = new STLLoader(manager).parse(await file.arrayBuffer());
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({ color: 0xd8cfc0, roughness: 0.55, metalness: 0.05, vertexColors: !!geo.hasColors });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = file.name;
      // STL обычно хранится с осью Z вверх (так принято в CAD и слайсерах).
      return { object: mesh, animations: [], kind: 'model', upAxis: 'z' };
    }
    case 'fbx': {
      const loader = new FBXLoader(manager);
      const object = await loader.loadAsync(url);
      return { object, animations: object.animations || [], kind: 'model', upAxis: 'y' };
    }
    case 'dae': {
      const loader = new ColladaLoader(manager);
      const res = await loader.loadAsync(url);
      return { object: res.scene, animations: res.scene.animations || res.animations || [], kind: 'model', upAxis: 'y' };
    }
    case '3mf': {
      const loader = new ThreeMFLoader(manager);
      const object = loader.parse(await file.arrayBuffer());
      upgradeMaterials(object);
      return { object, animations: [], kind: 'model', upAxis: 'z' };
    }
    case 'ply': {
      const buf = await file.arrayBuffer();
      const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(buf.byteLength, 4096)));
      if (/property\s+\w+\s+f_dc_0/.test(head)) {
        const geo = new GaussianSplatPLYLoader(manager).parse(buf);
        return { object: splatPoints(geo), animations: [], kind: 'points', upAxis: 'y', note: 'Гауссов сплат показан как облако точек.', splat: true };
      }
      const geo = new PLYLoader(manager).parse(buf);
      const hasFaces = !!geo.index || /element\s+face\s+[1-9]/.test(head);
      if (hasFaces) {
        if (!geo.attributes.normal) geo.computeVertexNormals();
        const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xd8cfc0, roughness: 0.6, vertexColors: !!geo.attributes.color }));
        return { object: mesh, animations: [], kind: 'model', upAxis: 'y' };
      }
      return { object: makePoints(geo), animations: [], kind: 'points', upAxis: 'y' };
    }
    case 'pcd': {
      const pts = new PCDLoader(manager).parse(await file.arrayBuffer());
      return { object: makePoints(pts.geometry), animations: [], kind: 'points', upAxis: 'y' };
    }
    case 'splat': {
      const geo = new SPLATLoader(manager).parse(await file.arrayBuffer());
      return { object: splatPoints(geo), animations: [], kind: 'points', upAxis: 'y', note: 'Гауссов сплат показан как облако точек.', splat: true };
    }
    case 'spz': {
      const geo = await new SPZLoader(manager).parse(await file.arrayBuffer());
      return { object: splatPoints(geo), animations: [], kind: 'points', upAxis: 'y', note: 'Гауссов сплат показан как облако точек.', splat: true };
    }
    case 'las': {
      const { geometry, note } = parseLAS(await file.arrayBuffer());
      return { object: makePoints(geometry), animations: [], kind: 'points', upAxis: 'z', note };
    }
    case 'xyz':
    case 'pts':
    case 'txt': {
      const geometry = parseXYZ(await file.text());
      return { object: makePoints(geometry), animations: [], kind: 'points', upAxis: 'z' };
    }
    default:
      throw new Error(`Формат .${e} не поддерживается`);
  }
}

// Старые Phong/Lambert-материалы заменяются на PBR, чтобы освещение выглядело одинаково.
function upgradeMaterials(root) {
  root.traverse((o) => {
    if (!o.isMesh) return;
    const conv = (m) => {
      if (!m || m.isMeshStandardMaterial || m.isShaderMaterial) return m;
      const n = new THREE.MeshStandardMaterial({
        color: m.color ? m.color.clone() : 0xcccccc,
        map: m.map || null, normalMap: m.normalMap || null, alphaMap: m.alphaMap || null,
        transparent: m.transparent, opacity: m.opacity ?? 1, side: m.side, vertexColors: m.vertexColors,
        roughness: m.shininess !== undefined ? Math.max(0.15, 1 - m.shininess / 200) : 0.6, metalness: 0,
        emissive: m.emissive ? m.emissive.clone() : 0x000000, emissiveMap: m.emissiveMap || null,
        name: m.name,
      });
      return n;
    };
    o.material = Array.isArray(o.material) ? o.material.map(conv) : conv(o.material);
  });
}

export function makePoints(geo) {
  const color = geo.attributes.color;
  const mat = new THREE.PointsMaterial({ size: 0.01, sizeAttenuation: true, vertexColors: !!color, color: color ? 0xffffff : 0xb8c4d6 });
  if (color && color.itemSize === 4) { mat.transparent = true; mat.alphaTest = 0.05; }
  const p = new THREE.Points(geo, mat);
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return p;
}

function splatPoints(geo) {
  // Сплат хранит ковариацию для эллипсоидов; для облака точек достаточно позиции и цвета.
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', geo.attributes.position);
  if (geo.attributes.color) g.setAttribute('color', geo.attributes.color);
  const p = makePoints(g);
  // У большинства сплатов ось Y направлена вниз (как у камер в COLMAP).
  p.rotation.x = Math.PI;
  return p;
}

// --- LAS (несжатый, версии 1.0–1.4) ---
export function parseLAS(buf) {
  const dv = new DataView(buf);
  const sig = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (sig !== 'LASF') throw new Error('Это не LAS-файл');
  const minor = dv.getUint8(25);
  const offset = dv.getUint32(96, true);
  const fmtRaw = dv.getUint8(104);
  if (fmtRaw & 0xC0) throw new Error('Сжатый LAZ пока не поддерживается: распакуйте его в LAS (например, в CloudCompare).');
  const fmt = fmtRaw & 0x3f;
  const recLen = dv.getUint16(105, true);
  let count = dv.getUint32(107, true);
  if (minor >= 4 && count === 0) count = Number(dv.getBigUint64(247, true));
  const sx = dv.getFloat64(131, true), sy = dv.getFloat64(139, true), sz = dv.getFloat64(147, true);
  const ox = dv.getFloat64(155, true), oy = dv.getFloat64(163, true), oz = dv.getFloat64(171, true);
  const minX = dv.getFloat64(187, true), minY = dv.getFloat64(203, true), minZ = dv.getFloat64(219, true);
  const maxX = dv.getFloat64(179, true), maxY = dv.getFloat64(195, true);
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const rgbOff = { 2: 20, 3: 28, 5: 28, 7: 30, 8: 30, 10: 30 }[fmt];
  const avail = Math.floor((buf.byteLength - offset) / recLen);
  count = Math.min(count, avail);
  const LIMIT = 8_000_000;
  const step = count > LIMIT ? Math.ceil(count / LIMIT) : 1;
  const n = Math.floor(count / step);
  const pos = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  let maxI = 1;
  const inten = new Float32Array(n);
  let rgbMax = 0;
  for (let i = 0, k = 0; k < n; i += step, k++) {
    const p = offset + i * recLen;
    pos[k * 3] = dv.getInt32(p, true) * sx + ox - cx;
    pos[k * 3 + 1] = dv.getInt32(p + 4, true) * sy + oy - cy;
    pos[k * 3 + 2] = dv.getInt32(p + 8, true) * sz + oz - minZ;
    inten[k] = dv.getUint16(p + 12, true);
    if (inten[k] > maxI) maxI = inten[k];
    if (rgbOff !== undefined) {
      const r = dv.getUint16(p + rgbOff, true), g = dv.getUint16(p + rgbOff + 2, true), b = dv.getUint16(p + rgbOff + 4, true);
      col[k * 3] = r; col[k * 3 + 1] = g; col[k * 3 + 2] = b;
      rgbMax = Math.max(rgbMax, r, g, b);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (rgbOff !== undefined && rgbMax > 0) {
    const d = rgbMax > 255 ? 65535 : 255;
    for (let i = 0; i < col.length; i++) col[i] = srgbToLinear(col[i] / d);
    geometry.setAttribute('color', new THREE.BufferAttribute(col, 3));
  } else {
    for (let k = 0; k < n; k++) { const v = srgbToLinear(0.15 + 0.85 * Math.sqrt(inten[k] / maxI)); col.set([v, v, v], k * 3); }
    geometry.setAttribute('color', new THREE.BufferAttribute(col, 3));
  }
  const note = step > 1 ? `Точек ${count.toLocaleString('ru')}: показана каждая ${step}-я.` : undefined;
  return { geometry, note };
}

// --- XYZ / PTS / TXT: строки «x y z [r g b]» или «x y z intensity r g b» ---
export function parseXYZ(text) {
  const lines = text.split(/\r?\n/);
  const pos = [];
  const col = [];
  let hasColor = false;
  let colorMax = 0;
  for (const line of lines) {
    const t = line.trim();
    if (!t || t[0] === '#' || t[0] === '/') continue;
    const v = t.split(/[\s,;]+/).map(Number);
    if (v.length < 3 || v.slice(0, 3).some(Number.isNaN)) continue;
    pos.push(v[0], v[1], v[2]);
    if (v.length >= 6) {
      const rgb = v.slice(v.length - 3);
      hasColor = true;
      col.push(...rgb);
      colorMax = Math.max(colorMax, ...rgb);
    } else col.push(1, 1, 1);
  }
  if (!pos.length) throw new Error('В файле не нашлось точек');
  // Центрируем, чтобы не терять точность во float32.
  let cx = 0, cy = 0, minZ = Infinity;
  const n = pos.length / 3;
  for (let i = 0; i < n; i++) { cx += pos[i * 3]; cy += pos[i * 3 + 1]; minZ = Math.min(minZ, pos[i * 3 + 2]); }
  cx /= n; cy /= n;
  const p = new Float32Array(pos.length);
  for (let i = 0; i < n; i++) { p[i * 3] = pos[i * 3] - cx; p[i * 3 + 1] = pos[i * 3 + 1] - cy; p[i * 3 + 2] = pos[i * 3 + 2] - minZ; }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(p, 3));
  if (hasColor) {
    const d = colorMax > 1 ? 255 : 1;
    g.setAttribute('color', new THREE.BufferAttribute(Float32Array.from(col, (c) => srgbToLinear(c / d)), 3));
  }
  return g;
}

function srgbToLinear(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
