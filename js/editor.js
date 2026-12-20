import * as THREE from 'three';
import { TransformControls } from 'three/addons/controls/TransformControls.js';

/**
 * Редактор модели: дерево частей, видимость, наборы, цвет и прозрачность,
 * перемещение частей, позы по костям скелета, выражения лица и отмена действий.
 * Часть — это узел сцены (группа или сетка) либо отдельный материал внутри сетки
 * с несколькими материалами (тогда скрывается только этот кусок).
 */
export class PartsEditor {
  constructor(viewer) {
    this.v = viewer;
    this.object = null;
    this.parts = [];
    this.selected = null;
    this.box = new THREE.BoxHelper(undefined, 0xffb547);
    this.box.visible = false;
    this.box.material.depthTest = false;
    this.box.renderOrder = 999;
    this.ray = new THREE.Raycaster();
    this._tick = () => { if (this.box.visible && this.selected) this.box.setFromObject(this.selected.obj); };
    this.tc = null;          // стрелки и кольца на модели
    this.mode = 'parts';     // parts | pose | face
    this.vrm = null;
    this.bones = [];
    this.exprs = [];
    this.boneSel = null;
    this.history = [];
    this.future = [];
    this.onChange = null;    // вызывается после перетаскивания на модели
  }

  /** Готовит модель к редактированию. Повторный вызов для той же модели ничего не меняет. */
  attach(object, { vrm = null } = {}) {
    if (this.object === object) return;
    this.detach();
    this.object = object;
    if (!object) return;
    this.vrm = vrm;
    const v = this.v;
    v.autoRotate = false;
    v.stand.rotation.y = 0;
    if (v.mode !== 'standard') v.setMode('standard');
    // У каждой сетки свои копии материалов, чтобы правка одной части не меняла другие.
    object.traverse((o) => {
      if (!o.isMesh) return;
      const clone = (m) => { const c = m.clone(); c.userData.orig = { color: m.color?.getHex(), opacity: m.opacity, transparent: m.transparent, depthWrite: m.depthWrite, visible: m.visible }; return c; };
      o.material = Array.isArray(o.material) ? o.material.map(clone) : clone(o.material);
      if (v.origMaterials.has(o)) v.origMaterials.set(o, o.material);
    });
    this.parts = buildParts(object);
    this.materials = [];
    object.traverse((o) => { if (o.isMesh) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => this.materials.push(m)); });
    for (const p of this.parts) if (p.slot == null) p.orig = xfOf(p.obj);
    this.bones = buildBones(object, vrm);
    for (const b of this.bones) b.rest = xfOf(b.node);
    this.exprs = buildExpressions(object, vrm);
    this.history = [];
    this.future = [];
    v.scene.add(this.box);
    v.frameCallbacks.add(this._tick);
  }

  detach() {
    this.setMode('parts');
    this.gizmo(null);
    this.select(null);
    this.boneSel = null;
    this.v.scene.remove(this.box);
    this.v.frameCallbacks.delete(this._tick);
    this.object = null;
    this.parts = [];
  }

  isVisible(p) { return p.slot == null ? p.obj.visible : p.obj.material[p.slot].visible; }

  setVisible(p, on) {
    this.push();
    this.setRaw(p, on);
    this.refresh();
  }

  /** Видна ли часть на экране с учётом скрытых родителей. */
  shown(p) {
    if (!this.isVisible(p)) return false;
    for (let o = p.obj.parent; o && o !== this.object.parent; o = o.parent) if (!o.visible) return false;
    if (p.slot == null && p.obj.isMesh && Array.isArray(p.obj.material)) return p.obj.material.some((m) => m.visible);
    return true;
  }

  /** Оставить только эту часть (и то, что внутри неё). */
  isolate(p) {
    this.push();
    for (const q of this.parts) this.setRaw(q, false);
    // Показываем саму часть, её предков и всё содержимое.
    for (let o = p.obj; o && o !== this.object.parent; o = o.parent) o.visible = true;
    if (p.slot != null) { const keep = slotFamily(p.obj, p.slot); p.obj.material.forEach((m, i) => { m.visible = keep.includes(i); }); }
    else p.obj.traverse((o) => { o.visible = true; if (o.isMesh && Array.isArray(o.material)) o.material.forEach((m) => { m.visible = true; }); });
    this.refresh();
  }

  setAll(on) {
    this.push();
    for (const q of this.parts) this.setRaw(q, on);
    this.object.visible = true;
    this.refresh();
  }

  setRaw(p, on) {
    if (p.slot == null) p.obj.visible = on;
    else for (const i of slotFamily(p.obj, p.slot)) p.obj.material[i].visible = on;
  }

  refresh() {
    // В режимах «Глина», «Рентген» и т. п. материалы подменены — пересобираем.
    if (this.v.mode !== 'standard') this.v.setMode(this.v.mode);
    if (this.selected) this.select(this.selected);
  }

  select(p) {
    this.selected = p;
    this.box.visible = !!p && this.shown(p);
    if (this.box.visible) this.box.setFromObject(p.obj);
  }

  materialOf(p) {
    if (!p) return null;
    if (p.slot != null) return p.obj.material[p.slot];
    if (p.obj.isMesh && !Array.isArray(p.obj.material)) return p.obj.material;
    return null;
  }

  setColor(p, hex) { this.pushOnce('color'); const m = this.materialOf(p); if (m?.color) { m.color.set(hex); if (m.uniforms?.litFactor) m.uniforms.litFactor.value.set(hex); } }

  setOpacity(p, a) {
    const m = this.materialOf(p);
    if (!m) return;
    this.pushOnce('opacity');
    m.opacity = a;
    m.transparent = a < 1 || m.userData.orig.transparent;
    m.depthWrite = a >= 1 ? m.userData.orig.depthWrite : false;
    m.needsUpdate = true;
  }

  resetMaterial(p) {
    const m = this.materialOf(p);
    if (!m) return;
    this.push();
    const o = m.userData.orig;
    if (m.color && o.color != null) m.color.setHex(o.color);
    m.opacity = o.opacity; m.transparent = o.transparent; m.depthWrite = o.depthWrite;
    m.needsUpdate = true;
  }

  /** Часть под пальцем (x, y — координаты на экране). */
  pick(x, y) {
    const rect = this.v.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((x - rect.left) / rect.width) * 2 - 1, -((y - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(ndc, this.v.camera);
    const hits = this.ray.intersectObject(this.object, true);
    for (const h of hits) {
      const o = h.object;
      if (!o.isMesh) continue;
      let vis = true;
      for (let a = o; a && a !== this.object.parent; a = a.parent) if (!a.visible) { vis = false; break; }
      if (!vis) continue;
      if (Array.isArray(o.material)) {
        let slot = h.face?.materialIndex ?? 0;
        if (!o.material[slot]?.visible) continue;
        if (isOutline(o.material[slot])) slot = o.material.findIndex((m) => `${m.name} (Outline)` === o.material[slot].name);
        return this.parts.find((p) => p.obj === o && p.slot === slot) || this.parts.find((p) => p.obj === o);
      }
      return this.parts.find((p) => p.obj === o && p.slot == null);
    }
    return null;
  }

  // ---------- Наборы ----------
  snapshot() {
    const s = {};
    for (const p of this.parts) s[p.key] = this.isVisible(p) ? 1 : 0;
    return s;
  }

  apply(state) {
    this.push();
    for (const p of this.parts) if (p.key in state) this.setRaw(p, !!state[p.key]);
    this.refresh();
  }

  // ---------- Стрелки и кольца на модели ----------
  ensureTC() {
    if (this.tc) return this.tc;
    const v = this.v;
    const tc = this.tc = new TransformControls(v.camera, v.canvas);
    tc.setSize(1.15);
    tc.addEventListener('dragging-changed', (e) => {
      v.controls.enabled = !e.value;
      if (e.value) this.push();
      else { this.lastDrag = performance.now(); this.onChange?.(); }
    });
    tc.addEventListener('objectChange', () => { this.lastDrag = performance.now(); });
    this.tcHelper = tc.getHelper();
    return tc;
  }

  /** Показывает стрелки (translate), кольца (rotate) или кубики (scale) на объекте; null — убрать. */
  gizmo(obj, mode = 'translate') {
    if (!obj) {
      if (this.tc) { this.tc.detach(); this.v.scene.remove(this.tcHelper); }
      this.gizmoMode = null;
      return;
    }
    const tc = this.ensureTC();
    tc.attach(obj);
    tc.setMode(mode);
    tc.setSpace(mode === 'translate' ? 'world' : 'local');
    this.v.scene.add(this.tcHelper);
    this.gizmoMode = mode;
  }

  /** Только что тянули стрелки — касание не считаем выбором. */
  busyDragging() { return this.tc?.dragging || performance.now() - (this.lastDrag || 0) < 350; }

  resetTransform(p) {
    if (!p?.orig) return;
    this.push();
    setXf(p.obj, p.orig);
  }

  // ---------- Режимы ----------
  setMode(mode) {
    if (mode === this.mode) return;
    this.gizmo(null);
    if (this.skel) { this.v.scene.remove(this.skel); this.skel.dispose?.(); this.skel = null; }
    this.mode = mode;
    if (mode === 'pose' && this.object) {
      // Анимация перехватывает кости — останавливаем её на время позирования.
      if (this.v.mixer) { this.v.mixer.stopAllAction(); this.animStopped = true; }
      this.skel = new THREE.SkeletonHelper(this.object);
      this.skel.material.depthTest = false;
      this.skel.material.transparent = true;
      this.skel.material.opacity = 0.7;
      this.skel.renderOrder = 998;
      this.v.scene.add(this.skel);
      if (this.boneSel) this.gizmo(this.boneSel.node, 'rotate');
    }
    if (mode !== 'parts') this.select(null);
  }

  // ---------- Поза ----------
  selectBone(b, gizmoMode = 'rotate') {
    this.boneSel = b;
    if (b) this.gizmo(b.node, gizmoMode); else this.gizmo(null);
  }

  /** Ближайший к пальцу сустав. */
  pickBone(x, y) {
    if (!this.bones.length) return null;
    const rect = this.v.canvas.getBoundingClientRect();
    const cam = this.v.camera;
    const p = new THREE.Vector3();
    let best = null;
    let bestD = 56;
    // Сначала смотрим, куда попал палец на модели, и берём кость, ближайшую к этой точке.
    const ndc = new THREE.Vector2(((x - rect.left) / rect.width) * 2 - 1, -((y - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(ndc, cam);
    const hit = this.ray.intersectObject(this.object, true).find((h) => h.object.isMesh && h.object.visible);
    if (hit) {
      let d3 = Infinity;
      for (const b of this.bones) {
        if (b.fine) continue;
        const d = b.node.getWorldPosition(p).distanceTo(hit.point);
        if (d < d3) { d3 = d; best = b; }
      }
      return best;
    }
    for (const b of this.bones) {
      b.node.getWorldPosition(p).project(cam);
      const sx = rect.left + (p.x + 1) / 2 * rect.width;
      const sy = rect.top + (1 - p.y) / 2 * rect.height;
      const d = Math.hypot(sx - x, sy - y);
      if (p.z < 1 && d < bestD) { bestD = d; best = b; }
    }
    return best;
  }

  setBoneRot(b, axis, deg) {
    this.pushOnce(`bone-${axis}`);
    b.node.rotation[axis] = THREE.MathUtils.degToRad(deg);
  }

  resetBone(b) { this.push(); setXf(b.node, b.rest); }

  resetPose() { this.push(); for (const b of this.bones) setXf(b.node, b.rest); }

  /** Поза и выражение лица в виде простого объекта (для сохранения). */
  poseSnapshot() {
    const bones = {};
    for (const b of this.bones) {
      const q = b.node.quaternion;
      if (b.rest && q.angleTo(b.rest.q) < 1e-4 && b.node.position.distanceTo(b.rest.p) < 1e-6) continue;
      bones[b.key] = { q: q.toArray().map((n) => +n.toFixed(5)), p: b.node.position.toArray().map((n) => +n.toFixed(5)) };
    }
    const expr = {};
    for (const e of this.exprs) { const val = e.get(); if (val > 0.001) expr[e.key] = +val.toFixed(3); }
    return { bones, expr };
  }

  applyPose(pose) {
    this.push();
    for (const b of this.bones) {
      const x = pose.bones?.[b.key];
      if (x) { b.node.quaternion.fromArray(x.q); b.node.position.fromArray(x.p); } else setXf(b.node, b.rest);
    }
    if (pose.expr) for (const e of this.exprs) e.set(pose.expr[e.key] || 0);
  }

  // ---------- Лицо ----------
  setExpr(e, value) { this.pushOnce(`expr-${e.key}`); e.set(value); }
  resetFace() { this.push(); for (const e of this.exprs) e.set(0); }

  // ---------- Отмена и повтор ----------
  capture() {
    return {
      vis: this.parts.map((p) => (p.slot == null ? p.obj.visible : p.obj.material.map((m) => m.visible))),
      mats: this.materials.map((m) => [m.color?.getHex(), m.opacity, m.transparent, m.depthWrite]),
      xf: this.parts.map((p) => (p.slot == null ? xfOf(p.obj) : null)),
      bones: this.bones.map((b) => xfOf(b.node)),
      expr: this.exprs.map((e) => e.get()),
    };
  }

  restore(st) {
    this.parts.forEach((p, i) => {
      const x = st.vis[i];
      if (p.slot == null) p.obj.visible = x;
      else p.obj.material.forEach((m, j) => { m.visible = x[j]; });
      if (st.xf[i]) setXf(p.obj, st.xf[i]);
    });
    this.materials.forEach((m, i) => {
      const [c, o, t, d] = st.mats[i];
      if (m.color && c != null) m.color.setHex(c);
      if (m.opacity !== o || m.transparent !== t) m.needsUpdate = true;
      m.opacity = o; m.transparent = t; m.depthWrite = d;
    });
    this.bones.forEach((b, i) => setXf(b.node, st.bones[i]));
    this.exprs.forEach((e, i) => e.set(st.expr[i]));
    this.refresh();
  }

  push() {
    if (!this.object) return;
    this.history.push(this.capture());
    if (this.history.length > 60) this.history.shift();
    this.future = [];
    this.lastTag = null;
  }

  /** Для ползунков: одно действие на всё движение пальца, а не на каждый шаг. */
  pushOnce(tag) {
    const now = performance.now();
    if (this.lastTag !== tag || now - this.lastTagAt > 900) { this.push(); this.lastTag = tag; }
    this.lastTagAt = now;
  }

  canUndo() { return this.history.length > 0; }
  canRedo() { return this.future.length > 0; }
  undo() { if (!this.history.length) return false; this.future.push(this.capture()); this.restore(this.history.pop()); this.lastTag = null; return true; }
  redo() { if (!this.future.length) return false; this.history.push(this.capture()); this.restore(this.future.pop()); this.lastTag = null; return true; }

  hiddenCount() { return this.parts.filter((p) => !this.shown(p)).length; }

  /**
   * Выполняет fn, пока у сеток с несколькими материалами нет скрытых кусков:
   * так экспорт в GLB сохраняет модель ровно такой, как она видна.
   */
  async withVisibleGeometry(fn) {
    const swaps = [];
    const matSwaps = [];
    const target = this.object || this.v.object;
    target?.traverse((o) => {
      if (!o.isMesh) return;
      const list = Array.isArray(o.material) ? o.material : [o.material];
      // Контуры MToon в GLB не переносятся — убираем их из копии.
      const keep = (m) => m?.visible && !isOutline(m);
      if (Array.isArray(o.material) && !o.material.every(keep)) {
        const g = o.geometry.clone();
        g.groups = o.geometry.groups.filter((gr) => keep(o.material[gr.materialIndex]));
        swaps.push([o, o.geometry]);
        o.geometry = g;
      }
      // Материалы аниме-моделей (MToon) GLB не понимает — сохраняем как простой материал с той же текстурой.
      if (list.some((m) => m?.isShaderMaterial)) {
        matSwaps.push([o, o.material]);
        const conv = (m) => (m?.isShaderMaterial ? toBasic(m) : m);
        o.material = Array.isArray(o.material) ? o.material.map(conv) : conv(o.material);
      }
    });
    try { return await fn(); }
    finally {
      for (const [o, g] of swaps) { o.geometry.dispose(); o.geometry = g; }
      for (const [o, m] of matSwaps) o.material = m;
    }
  }
}

function toBasic(m) {
  const u = m.uniforms || {};
  const b = new THREE.MeshBasicMaterial({
    name: m.name,
    map: m.map ?? u.map?.value ?? null,
    color: (m.color ?? u.litFactor?.value ?? new THREE.Color(1, 1, 1)).clone?.() ?? 0xffffff,
    transparent: m.transparent, opacity: m.opacity ?? 1, alphaTest: m.alphaTest || 0,
    side: m.side, visible: m.visible,
  });
  return b;
}

const xfOf = (o) => ({ p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() });
const setXf = (o, x) => { o.position.copy(x.p); o.quaternion.copy(x.q); o.scale.copy(x.s); };

// Названия костей VRM по-русски.
const BONE_RU = {
  hips: 'Таз', spine: 'Живот', chest: 'Грудь', upperChest: 'Верх груди', neck: 'Шея', head: 'Голова', jaw: 'Челюсть',
  Eye: 'глаз', Shoulder: 'ключица', UpperArm: 'плечо', LowerArm: 'предплечье', Hand: 'кисть',
  UpperLeg: 'бедро', LowerLeg: 'голень', Foot: 'стопа', Toes: 'пальцы ног',
  Thumb: 'большой', Index: 'указательный', Middle: 'средний', Ring: 'безымянный', Little: 'мизинец',
  Metacarpal: '1', Proximal: '1', Intermediate: '2', Distal: '3',
};
const VRM_ORDER = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head', 'jaw', 'leftEye', 'rightEye',
  'leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes'];

function vrmBoneInfo(name) {
  if (BONE_RU[name]) return { name: BONE_RU[name], group: 'Тело' };
  const m = name.match(/^(left|right)(.+)$/);
  if (!m) return { name, group: 'Тело' };
  const side = m[1] === 'left' ? 'Лев.' : 'Прав.';
  const f = m[2].match(/^(Thumb|Index|Middle|Ring|Little)(Metacarpal|Proximal|Intermediate|Distal)$/);
  if (f) {
    const seg = { Thumb: { Metacarpal: '1', Proximal: '2', Distal: '3' } }[f[1]]?.[f[2]] || BONE_RU[f[2]];
    return { name: `${BONE_RU[f[1]]} ${seg}`, group: m[1] === 'left' ? 'Пальцы левой руки' : 'Пальцы правой руки', fine: true };
  }
  const part = BONE_RU[m[2]] || m[2];
  const group = /Arm|Hand|Shoulder/.test(m[2]) ? (m[1] === 'left' ? 'Левая рука' : 'Правая рука') : /Eye/.test(m[2]) ? 'Тело' : 'Ноги';
  return { name: `${side} ${part}`, group };
}

/** Кости для позы: у VRM — нормализованные кости гуманоида, у остальных — кости скелета. */
function buildBones(root, vrm) {
  const out = [];
  const h = vrm?.humanoid;
  if (h) {
    const names = Object.keys(h.humanBones || {});
    names.sort((a, b) => { const ia = VRM_ORDER.indexOf(a); const ib = VRM_ORDER.indexOf(b); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib); });
    for (const n of names) {
      const node = h.getNormalizedBoneNode(n);
      if (!node) continue;
      out.push({ key: n, node, ...vrmBoneInfo(n), canMove: n === 'hips' });
    }
    if (out.length) return out;
  }
  const set = new Set();
  root.traverse((o) => { if (o.isSkinnedMesh) o.skeleton.bones.forEach((b) => set.add(b)); });
  if (!set.size) root.traverse((o) => { if (o.isBone) set.add(o); });
  let i = 0;
  for (const b of set) {
    const clean = (b.name || `Кость ${i + 1}`).replace(/^mixamorig[:_]?/i, '').replace(/^J_(Bip|Adj|Sec)_[CLR]?_?/, '').replace(/_/g, ' ');
    const fine = /finger|thumb|index|middle|ring|pinky|little|toe|hair|skirt|bust|sec/i.test(b.name);
    out.push({ key: b.name || `#${i}`, node: b, name: clean, group: fine ? 'Мелкие кости' : 'Кости', fine, canMove: i === 0 });
    i++;
  }
  return out;
}

// Выражения VRM по-русски.
const EXPR_RU = {
  happy: 'Радость', angry: 'Злость', sad: 'Грусть', relaxed: 'Спокойствие', surprised: 'Удивление', neutral: 'Нейтральное',
  aa: 'Рот «А»', ih: 'Рот «И»', ou: 'Рот «У»', ee: 'Рот «Э»', oh: 'Рот «О»',
  blink: 'Моргание', blinkLeft: 'Моргнуть левым', blinkRight: 'Моргнуть правым',
  lookUp: 'Взгляд вверх', lookDown: 'Взгляд вниз', lookLeft: 'Взгляд влево', lookRight: 'Взгляд вправо',
  joy: 'Радость', sorrow: 'Грусть', fun: 'Веселье', a: 'Рот «А»', i: 'Рот «И»', u: 'Рот «У»', e: 'Рот «Э»', o: 'Рот «О»',
  blink_l: 'Моргнуть левым', blink_r: 'Моргнуть правым',
};

/** Выражения: у VRM — его эмоции, у остальных — морфы (blend shapes) сеток. */
function buildExpressions(root, vrm) {
  const em = vrm?.expressionManager;
  if (em?.expressions?.length) {
    return em.expressions.map((x) => {
      const n = x.expressionName;
      return { key: n, name: EXPR_RU[n] || EXPR_RU[n.toLowerCase()] || n, get: () => em.getValue(n) ?? 0, set: (val) => em.setValue(n, val) };
    });
  }
  const map = new Map();
  root.traverse((o) => {
    if (!o.isMesh || !o.morphTargetDictionary || !o.morphTargetInfluences) return;
    for (const [n, idx] of Object.entries(o.morphTargetDictionary)) {
      if (!map.has(n)) map.set(n, []);
      map.get(n).push([o, idx]);
    }
  });
  return [...map].map(([n, list]) => ({
    key: n,
    name: n.replace(/^(Fcl_|blendShape\d*\.)/, '').replace(/_/g, ' '),
    get: () => list[0][0].morphTargetInfluences[list[0][1]] || 0,
    set: (val) => { for (const [o, i] of list) o.morphTargetInfluences[i] = val; },
  }));
}

function buildParts(root) {
  const parts = [];
  const countMeshes = (o) => { let n = 0; o.traverse((c) => { if (c.isMesh) n++; }); return n; };
  const walk = (o, depth, key) => {
    if (o.isBone) return;
    const meshes = countMeshes(o);
    if (!meshes) return;
    let d = depth;
    // Группы показываем, только если в них больше одной сетки, — меньше лишних строк.
    if (o !== root && (o.isMesh || meshes > 1)) {
      const used = o.isMesh && Array.isArray(o.material) ? [...new Set(o.geometry.groups.map((g) => g.materialIndex))].filter((i) => o.material[i] && !isOutline(o.material[i])) : [];
      // Сетка с одним «настоящим» материалом (плюс контур MToon) — одна строка с именем материала.
      const name = used.length === 1 && o.material[used[0]].name ? o.material[used[0]].name : partName(o);
      parts.push({ key, obj: o, slot: null, depth, name: name.replace(/_/g, ' '), mesh: !!o.isMesh, group: !o.isMesh });
      d = depth + 1;
      if (used.length > 1) {
        used.forEach((i) => {
          const m = o.material[i];
          parts.push({ key: `${key}#${i}`, obj: o, slot: i, depth: d, name: (m.name || `Материал ${i + 1}`).replace(/_/g, ' ') });
        });
      }
    }
    o.children.forEach((c, i) => walk(c, d, `${key}/${i}`));
  };
  walk(root, 0, 'r');
  return parts;
}

const isOutline = (m) => /\(Outline\)$/.test(m?.name || '');

/** Индексы материала и его контура (у моделей VRM контур — отдельный материал «… (Outline)»). */
function slotFamily(mesh, i) {
  const name = mesh.material[i]?.name;
  const out = [i];
  if (name) mesh.material.forEach((m, j) => { if (j !== i && m.name === `${name} (Outline)`) out.push(j); });
  return out;
}

function partName(o) {
  if (o.name) return o.name.replace(/_/g, ' ');
  if (o.isMesh) {
    const m = Array.isArray(o.material) ? null : o.material;
    if (m?.name) return m.name;
    return 'Часть';
  }
  return 'Группа';
}
