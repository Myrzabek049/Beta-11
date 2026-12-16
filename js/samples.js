import * as THREE from 'three';

// Каталог моделей, которые строятся прямо в приложении: ничего не нужно скачивать.
// Единицы — миллиметры (удобно для печати и AR в реальном размере).

const mat = (color, rough = 0.5, metal = 0) => new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal });

export const SAMPLES = [
  { id: 'gear', name: 'Шестерня', cat: 'Механика', icon: '⚙', make: gear },
  { id: 'bolt', name: 'Болт с гайкой', cat: 'Механика', icon: '🔩', make: bolt },
  { id: 'cube', name: 'Калибровочный куб 20 мм', cat: '3D-печать', icon: '▣', make: calibCube },
  { id: 'vase', name: 'Спиральная ваза', cat: '3D-печать', icon: '⚱', make: vase },
  { id: 'knot', name: 'Узел', cat: 'Искусство', icon: '∞', make: knot },
  { id: 'planet', name: 'Планета со спутником', cat: 'Наука', icon: '◍', make: planet, animated: true },
  { id: 'molecule', name: 'Молекула кофеина', cat: 'Наука', icon: '⌬', make: caffeine },
  { id: 'tree', name: 'Низкополигональное дерево', cat: 'Природа', icon: '🌲', make: tree },
  { id: 'house', name: 'Домик', cat: 'Архитектура', icon: '⌂', make: house },
  { id: 'chair', name: 'Стул', cat: 'Мебель', icon: '🪑', make: chair },
  { id: 'robot', name: 'Робот (анимация)', cat: 'Персонажи', icon: '🤖', make: robot, animated: true },
  { id: 'terrain', name: 'Облако точек: рельеф', cat: '3D-сканы', icon: '⋰', make: terrainCloud, points: true },
];

function gear() {
  const teeth = 18, rOut = 40, rIn = 34, rHole = 8;
  const s = new THREE.Shape();
  for (let i = 0; i < teeth; i++) {
    const a0 = (i / teeth) * Math.PI * 2;
    const step = (Math.PI * 2) / teeth;
    const pts = [[rIn, a0], [rOut, a0 + step * 0.2], [rOut, a0 + step * 0.45], [rIn, a0 + step * 0.65]];
    pts.forEach(([r, a], k) => { const x = Math.cos(a) * r, y = Math.sin(a) * r; if (i === 0 && k === 0) s.moveTo(x, y); else s.lineTo(x, y); });
  }
  s.closePath();
  const hole = new THREE.Path();
  hole.absarc(0, 0, rHole, 0, Math.PI * 2, true);
  s.holes.push(hole);
  for (let k = 0; k < 5; k++) {
    const h = new THREE.Path();
    const a = (k / 5) * Math.PI * 2;
    h.absarc(Math.cos(a) * 21, Math.sin(a) * 21, 6, 0, Math.PI * 2, true);
    s.holes.push(h);
  }
  const g = new THREE.ExtrudeGeometry(s, { depth: 10, bevelEnabled: true, bevelThickness: 1, bevelSize: 0.8, bevelSegments: 2, curveSegments: 24 });
  g.rotateX(-Math.PI / 2);
  return new THREE.Mesh(g, mat(0xb9c2cc, 0.35, 0.85));
}

function bolt() {
  const grp = new THREE.Group();
  const head = new THREE.Mesh(new THREE.CylinderGeometry(10, 10, 7, 6), mat(0xa9b1ba, 0.3, 0.9));
  head.position.y = 43.5;
  const shaft = new THREE.Mesh(threadGeometry(5, 40, 1.5), mat(0xa9b1ba, 0.3, 0.9));
  const nut = new THREE.Mesh(new THREE.CylinderGeometry(9, 9, 6, 6), mat(0xd9b25b, 0.3, 0.9));
  nut.position.y = 12;
  grp.add(head, shaft, nut);
  return grp;
}

function threadGeometry(r, len, pitch) {
  const segs = 48, turns = len / pitch;
  const pts = [];
  for (let i = 0; i <= turns * segs; i++) {
    const t = i / segs;
    const a = t * Math.PI * 2;
    pts.push(new THREE.Vector3(Math.cos(a) * r, t * pitch, Math.sin(a) * r));
  }
  const curve = new THREE.CatmullRomCurve3(pts);
  const g = new THREE.TubeGeometry(curve, pts.length * 2, pitch * 0.35, 6, false);
  const core = new THREE.CylinderGeometry(r * 0.92, r * 0.92, len, 32);
  core.translate(0, len / 2, 0);
  const merged = mergeGeos([g, core]);
  return merged;
}

function mergeGeos(list) {
  const geos = list.map((g) => g.index ? g.toNonIndexed() : g);
  const total = geos.reduce((s, g) => s + g.attributes.position.count, 0);
  const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3);
  let o = 0;
  for (const g of geos) {
    pos.set(g.attributes.position.array, o * 3);
    nor.set(g.attributes.normal.array, o * 3);
    o += g.attributes.position.count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  return out;
}

function calibCube() {
  const grp = new THREE.Group();
  const cube = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20), mat(0xff8a3d, 0.6));
  cube.position.y = 10;
  grp.add(cube);
  // Буквы осей на гранях
  const label = (t, color) => {
    const c = document.createElement('canvas'); c.width = c.height = 128;
    const g = c.getContext('2d'); g.fillStyle = color; g.font = 'bold 96px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(t, 64, 70);
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
    return new THREE.Mesh(new THREE.PlaneGeometry(14, 14), new THREE.MeshBasicMaterial({ map: tex, transparent: true }));
  };
  const x = label('X', '#fff'); x.position.set(10.05, 10, 0); x.rotation.y = Math.PI / 2;
  const y = label('Y', '#fff'); y.position.set(0, 10, 10.05);
  const z = label('Z', '#fff'); z.position.set(0, 20.05, 0); z.rotation.x = -Math.PI / 2;
  grp.add(x, y, z);
  return grp;
}

function vase() {
  const pts = [];
  for (let i = 0; i <= 40; i++) {
    const t = i / 40;
    const r = 18 + 14 * Math.sin(t * Math.PI * 1.1 + 0.3) - 6 * t;
    pts.push(new THREE.Vector2(Math.max(r, 2), t * 120));
  }
  const g = new THREE.LatheGeometry(pts, 96);
  const p = g.attributes.position;
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const a = Math.atan2(v.z, v.x) + v.y / 25;
    const k = 1 + 0.06 * Math.sin(a * 8);
    p.setXYZ(i, v.x * k, v.y, v.z * k);
  }
  g.computeVertexNormals();
  const bottom = new THREE.CircleGeometry(pts[0].x, 96).rotateX(Math.PI / 2);
  const m = new THREE.Group();
  m.add(new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0x3fd0b6, roughness: 0.4, side: THREE.DoubleSide })));
  m.add(new THREE.Mesh(bottom, mat(0x3fd0b6, 0.4)));
  return m;
}

function knot() {
  const g = new THREE.TorusKnotGeometry(30, 9, 300, 32, 3, 5);
  const m = new THREE.Mesh(g, new THREE.MeshPhysicalMaterial({ color: 0xffb547, roughness: 0.15, metalness: 0.2, clearcoat: 1 }));
  m.position.y = 45;
  const grp = new THREE.Group(); grp.add(m);
  return grp;
}

function planet() {
  const grp = new THREE.Group();
  const pivot = new THREE.Group(); pivot.name = 'pivot';
  pivot.position.y = 60;
  const c = document.createElement('canvas'); c.width = 512; c.height = 256;
  const g = c.getContext('2d');
  for (let y = 0; y < 256; y++) {
    const t = y / 256;
    g.fillStyle = `hsl(${25 + 15 * Math.sin(t * 30)}, 60%, ${45 + 15 * Math.sin(t * 13 + 1)}%)`;
    g.fillRect(0, y, 512, 1);
  }
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  const body = new THREE.Mesh(new THREE.SphereGeometry(35, 64, 32), new THREE.MeshStandardMaterial({ map: tex, roughness: 0.8 }));
  body.name = 'body';
  const ring = new THREE.Mesh(new THREE.RingGeometry(45, 62, 96), new THREE.MeshStandardMaterial({ color: 0xd8c7a0, side: THREE.DoubleSide, transparent: true, opacity: 0.75 }));
  ring.rotation.x = -Math.PI / 2 + 0.35;
  const orbit = new THREE.Group(); orbit.name = 'orbit';
  const moon = new THREE.Mesh(new THREE.SphereGeometry(7, 32, 16), mat(0xcfd4da, 0.9));
  moon.position.x = 80;
  orbit.add(moon);
  pivot.add(body, ring, orbit);
  grp.add(pivot);
  const clip = new THREE.AnimationClip('Вращение', 8, [
    new THREE.NumberKeyframeTrack('body.rotation[y]', [0, 8], [0, Math.PI * 2]),
    new THREE.NumberKeyframeTrack('orbit.rotation[y]', [0, 8], [0, Math.PI * 2]),
  ]);
  grp.animations = [clip];
  return grp;
}

function caffeine() {
  // Упрощённая 2D-структура, выдавленная в объём (координаты в ангстремах × 12).
  const atoms = [
    ['N', 0, 1.4], ['C', 1.2, 0.7], ['N', 1.2, -0.7], ['C', 0, -1.4], ['C', -1.2, -0.7], ['C', -1.2, 0.7],
    ['O', 2.3, 1.3], ['O', 0, -2.6], ['N', -2.5, -1.1], ['C', -3.2, 0], ['N', -2.5, 1.1],
    ['C', 0, 2.8], ['C', 2.4, -1.4], ['C', -3.1, -2.4],
  ];
  const bonds = [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 0], [1, 6], [3, 7], [4, 8], [8, 9], [9, 10], [10, 5], [0, 11], [2, 12], [8, 13]];
  const col = { C: 0x4a4f57, N: 0x3b6cff, O: 0xff4d4d };
  const rad = { C: 0.38, N: 0.36, O: 0.36 };
  const S = 12;
  const grp = new THREE.Group();
  const P = atoms.map(([, x, y], i) => new THREE.Vector3(x * S, 40 + y * S, (i % 3 - 1) * 2));
  atoms.forEach(([el], i) => {
    const m = new THREE.Mesh(new THREE.SphereGeometry(rad[el] * S, 32, 16), mat(col[el], 0.35));
    m.position.copy(P[i]); grp.add(m);
  });
  const bm = mat(0xdddddd, 0.4);
  for (const [a, b] of bonds) {
    const d = P[a].distanceTo(P[b]);
    const cyl = new THREE.Mesh(new THREE.CylinderGeometry(1.4, 1.4, d, 12), bm);
    cyl.position.copy(P[a]).lerp(P[b], 0.5);
    cyl.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), P[b].clone().sub(P[a]).normalize());
    grp.add(cyl);
  }
  return grp;
}

function tree() {
  const grp = new THREE.Group();
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(4, 6, 40, 7), new THREE.MeshStandardMaterial({ color: 0x7a5232, flatShading: true }));
  trunk.position.y = 20;
  grp.add(trunk);
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x3f9b4a, flatShading: true, roughness: 0.9 });
  [[0, 50, 0, 24], [-12, 62, 6, 16], [10, 66, -4, 18], [0, 80, 2, 14]].forEach(([x, y, z, r]) => {
    const g = new THREE.IcosahedronGeometry(r, 0);
    const m = new THREE.Mesh(g, leafMat); m.position.set(x, y, z); grp.add(m);
  });
  return grp;
}

function house() {
  const grp = new THREE.Group();
  const wall = new THREE.Mesh(new THREE.BoxGeometry(60, 40, 50), mat(0xf1e6d2, 0.9)); wall.position.y = 20;
  const roofG = new THREE.CylinderGeometry(0.01, 46, 30, 4, 1);
  roofG.rotateY(Math.PI / 4); roofG.scale(1.05, 1, 0.9);
  const roof = new THREE.Mesh(roofG, new THREE.MeshStandardMaterial({ color: 0xb5462f, flatShading: true })); roof.position.y = 55;
  const door = new THREE.Mesh(new THREE.BoxGeometry(12, 22, 1), mat(0x6b4226)); door.position.set(0, 11, 25.2);
  const win = mat(0x9fd4ff, 0.1, 0.2);
  const w1 = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 1), win); w1.position.set(-18, 24, 25.2);
  const w2 = w1.clone(); w2.position.x = 18;
  const chim = new THREE.Mesh(new THREE.BoxGeometry(6, 16, 6), mat(0x8a8a8a)); chim.position.set(15, 62, -8);
  grp.add(wall, roof, door, w1, w2, chim);
  return grp;
}

function chair() {
  const grp = new THREE.Group();
  const wood = mat(0xc08a52, 0.6);
  const seat = new THREE.Mesh(new THREE.BoxGeometry(420, 30, 420), wood); seat.position.y = 450;
  grp.add(seat);
  for (const [x, z] of [[-180, -180], [180, -180], [-180, 180], [180, 180]]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(35, 450, 35), wood); leg.position.set(x, 225, z); grp.add(leg);
  }
  const back = new THREE.Mesh(new THREE.BoxGeometry(420, 380, 25), wood); back.position.set(0, 660, -198);
  grp.add(back);
  return grp;
}

function robot() {
  const grp = new THREE.Group();
  const body = new THREE.Group(); body.name = 'body';
  const m1 = mat(0xe8ecf0, 0.4, 0.3), m2 = mat(0xffb547, 0.4), m3 = mat(0x2b323d, 0.6);
  const torso = new THREE.Mesh(new THREE.BoxGeometry(36, 40, 22), m1); torso.position.y = 58;
  const head = new THREE.Group(); head.name = 'head'; head.position.y = 88;
  const skull = new THREE.Mesh(new THREE.BoxGeometry(26, 20, 22), m1);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(20, 6, 1), m3); visor.position.set(0, 2, 11.2);
  const ant = new THREE.Mesh(new THREE.SphereGeometry(2.5, 12, 8), m2); ant.position.y = 15;
  head.add(skull, visor, ant);
  const armL = new THREE.Group(); armL.name = 'armL'; armL.position.set(-22, 74, 0);
  const armR = new THREE.Group(); armR.name = 'armR'; armR.position.set(22, 74, 0);
  for (const a of [armL, armR]) { const m = new THREE.Mesh(new THREE.BoxGeometry(8, 34, 8), m2); m.position.y = -15; a.add(m); }
  const legL = new THREE.Mesh(new THREE.BoxGeometry(10, 38, 10), m3); legL.position.set(-9, 19, 0);
  const legR = legL.clone(); legR.position.x = 9;
  body.add(torso, head, armL, armR, legL, legR);
  grp.add(body);
  const t = [0, 0.5, 1, 1.5, 2];
  grp.animations = [
    new THREE.AnimationClip('Привет', 2, [
      new THREE.NumberKeyframeTrack('armR.rotation[z]', t, [0, 2.6, 2.2, 2.6, 0]),
      new THREE.NumberKeyframeTrack('head.rotation[y]', t, [0, 0.3, 0, -0.3, 0]),
    ]),
    new THREE.AnimationClip('Танец', 1.2, [
      new THREE.NumberKeyframeTrack('body.rotation[y]', [0, 0.6, 1.2], [-0.4, 0.4, -0.4]),
      new THREE.NumberKeyframeTrack('armL.rotation[x]', [0, 0.6, 1.2], [1, -1, 1]),
      new THREE.NumberKeyframeTrack('armR.rotation[x]', [0, 0.6, 1.2], [-1, 1, -1]),
      new THREE.NumberKeyframeTrack('body.position[y]', [0, 0.3, 0.6, 0.9, 1.2], [0, 3, 0, 3, 0]),
    ]),
  ];
  return grp;
}

function terrainCloud() {
  const n = 160000;
  const pos = new Float32Array(n * 3), col = new Float32Array(n * 3);
  const c = new THREE.Color();
  for (let i = 0; i < n; i++) {
    const x = (Math.random() - 0.5) * 400, z = (Math.random() - 0.5) * 400;
    const h = 30 * Math.sin(x / 60) * Math.cos(z / 45) + 18 * Math.sin((x + z) / 25) + 50 * Math.exp(-((x - 60) ** 2 + (z + 40) ** 2) / 4000);
    pos.set([x, h + Math.random() * 1.5, z], i * 3);
    const t = (h + 50) / 130;
    c.setHSL(0.33 - t * 0.28, 0.55, 0.3 + t * 0.4);
    col.set([c.r, c.g, c.b], i * 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return new THREE.Points(g, new THREE.PointsMaterial({ size: 1, vertexColors: true }));
}

/** Готовит пример: имя, объект, анимации. */
export function buildSample(id) {
  const s = SAMPLES.find((x) => x.id === id);
  const object = s.make();
  object.name = s.name;
  object.traverse((o) => { if (o.geometry && !o.geometry.attributes.normal && o.isMesh) o.geometry.computeVertexNormals(); });
  return { object, animations: object.animations || [], kind: s.points ? 'points' : 'model', upAxis: 'y', name: s.name };
}

