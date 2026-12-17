import * as THREE from 'three';

/**
 * Редактор частей модели: дерево частей, видимость, наборы, цвет и прозрачность.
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
  }

  /** Готовит модель к редактированию. Повторный вызов для той же модели ничего не меняет. */
  attach(object) {
    if (this.object === object) return;
    this.detach();
    this.object = object;
    if (!object) return;
    const v = this.v;
    if (v.mode !== 'standard') v.setMode('standard');
    // У каждой сетки свои копии материалов, чтобы правка одной части не меняла другие.
    object.traverse((o) => {
      if (!o.isMesh) return;
      const clone = (m) => { const c = m.clone(); c.userData.orig = { color: m.color?.getHex(), opacity: m.opacity, transparent: m.transparent, depthWrite: m.depthWrite, visible: m.visible }; return c; };
      o.material = Array.isArray(o.material) ? o.material.map(clone) : clone(o.material);
      if (v.origMaterials.has(o)) v.origMaterials.set(o, o.material);
    });
    this.parts = buildParts(object);
    v.scene.add(this.box);
    v.frameCallbacks.add(this._tick);
  }

  detach() {
    this.select(null);
    this.v.scene.remove(this.box);
    this.v.frameCallbacks.delete(this._tick);
    this.object = null;
    this.parts = [];
  }

  isVisible(p) { return p.slot == null ? p.obj.visible : p.obj.material[p.slot].visible; }

  setVisible(p, on) {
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
    for (const q of this.parts) this.setRaw(q, false);
    // Показываем саму часть, её предков и всё содержимое.
    for (let o = p.obj; o && o !== this.object.parent; o = o.parent) o.visible = true;
    if (p.slot != null) { const keep = slotFamily(p.obj, p.slot); p.obj.material.forEach((m, i) => { m.visible = keep.includes(i); }); }
    else p.obj.traverse((o) => { o.visible = true; if (o.isMesh && Array.isArray(o.material)) o.material.forEach((m) => { m.visible = true; }); });
    this.refresh();
  }

  setAll(on) {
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

  setColor(p, hex) { const m = this.materialOf(p); if (m?.color) { m.color.set(hex); if (m.uniforms?.litFactor) m.uniforms.litFactor.value.set(hex); } }

  setOpacity(p, a) {
    const m = this.materialOf(p);
    if (!m) return;
    m.opacity = a;
    m.transparent = a < 1 || m.userData.orig.transparent;
    m.depthWrite = a >= 1 ? m.userData.orig.depthWrite : false;
    m.needsUpdate = true;
  }

  resetMaterial(p) {
    const m = this.materialOf(p);
    if (!m) return;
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
    for (const p of this.parts) if (p.key in state) this.setRaw(p, !!state[p.key]);
    this.refresh();
  }

  hiddenCount() { return this.parts.filter((p) => !this.shown(p)).length; }

  /**
   * Выполняет fn, пока у сеток с несколькими материалами нет скрытых кусков:
   * так экспорт в GLB сохраняет модель ровно такой, как она видна.
   */
  async withVisibleGeometry(fn) {
    const swaps = [];
    this.object?.traverse((o) => {
      if (!o.isMesh || !Array.isArray(o.material) || o.material.every((m) => m.visible)) return;
      const g = o.geometry.clone();
      g.groups = o.geometry.groups.filter((gr) => o.material[gr.materialIndex]?.visible);
      swaps.push([o, o.geometry]);
      o.geometry = g;
    });
    try { return await fn(); }
    finally { for (const [o, g] of swaps) { o.geometry.dispose(); o.geometry = g; } }
  }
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
