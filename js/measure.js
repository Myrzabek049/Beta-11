import * as THREE from 'three';

/** Инструмент «линейка»: 2 точки — расстояние, 3 точки — угол в средней точке. */
export class MeasureTool {
  constructor(viewer, labelsEl, onChange) {
    this.v = viewer;
    this.labelsEl = labelsEl;
    this.onChange = onChange;
    this.enabled = false;
    this.mode = 'distance';
    this.points = [];
    this.group = new THREE.Group();
    this.group.renderOrder = 10;
    viewer.helpers.add(this.group);
    this.labels = [];
    this.ray = new THREE.Raycaster();
    this.unit = { name: 'мм', factor: 1 };
    viewer.frameCallbacks.add(() => this.updateLabels());
  }

  setEnabled(on) { this.enabled = on; if (!on) this.reset(); }
  setMode(m) { this.mode = m; this.reset(); }
  setUnit(u) { this.unit = u; this.rebuild(); }

  reset() {
    this.points = [];
    this.rebuild();
  }

  /** Возвращает точку на модели под курсором или null. */
  pick(clientX, clientY) {
    const rect = this.v.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(ndc, this.v.camera);
    const size = this.v.size.length() || 1;
    this.ray.params.Points.threshold = size / 300;
    const objs = this.v.modelMeshes();
    const hits = this.ray.intersectObjects(objs, false).filter((h) => !this.v.clip.enabled || this.v.clipPlane.distanceToPoint(h.point) >= 0);
    return hits[0]?.point || null;
  }

  add(point) {
    const max = this.mode === 'angle' ? 3 : 2;
    if (this.points.length >= max) this.points = [];
    this.points.push(point.clone());
    this.rebuild();
  }

  // Точки хранятся в мировых координатах, а размеры модели — в координатах «стенда» (без автоповорота).
  rebuild() {
    this.group.clear();
    this.labels.forEach((l) => l.el.remove());
    this.labels = [];
    const size = this.v.size.length() || 1;
    const r = size / 160;
    const dotMat = new THREE.MeshBasicMaterial({ color: 0xffb547, depthTest: false });
    const lineMat = new THREE.LineBasicMaterial({ color: 0xffb547, depthTest: false });
    for (const p of this.points) {
      const s = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), dotMat);
      s.position.copy(p);
      s.renderOrder = 10;
      this.group.add(s);
    }
    if (this.points.length >= 2) {
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(this.points), lineMat);
      line.renderOrder = 10;
      this.group.add(line);
    }
    let result = null;
    const f = this.unit.factor;
    const scale = this.v.modelScale || 1; // единицы сцены → единицы файла
    const fmt = (mm) => `${formatNum(mm / f)} ${this.unit.name}`;
    if (this.points.length >= 2) {
      for (let i = 1; i < this.points.length; i++) {
        const a = this.points[i - 1], b = this.points[i];
        const d = a.distanceTo(b) * scale;
        this.addLabel(a.clone().lerp(b, 0.5), fmt(d));
        if (this.mode === 'distance') {
          const dx = Math.abs(a.x - b.x) * scale, dy = Math.abs(a.y - b.y) * scale, dz = Math.abs(a.z - b.z) * scale;
          result = { text: `Расстояние: ${fmt(d)}`, sub: `ΔX ${fmt(dx)} · ΔY ${fmt(dy)} · ΔZ ${fmt(dz)}` };
        }
      }
    }
    if (this.mode === 'angle' && this.points.length === 3) {
      const [a, b, c] = this.points;
      const ang = THREE.MathUtils.radToDeg(a.clone().sub(b).angleTo(c.clone().sub(b)));
      this.addLabel(b, `${ang.toFixed(1)}°`);
      result = { text: `Угол: ${ang.toFixed(1)}°` };
    }
    const need = (this.mode === 'angle' ? 3 : 2) - this.points.length;
    this.onChange?.(result, need);
  }

  addLabel(pos, text) {
    const el = document.createElement('div');
    el.className = 'mlabel';
    el.textContent = text;
    this.labelsEl.appendChild(el);
    this.labels.push({ el, pos });
  }

  updateLabels() {
    if (!this.labels.length) return;
    const rect = this.v.canvas.getBoundingClientRect();
    const v = new THREE.Vector3();
    for (const l of this.labels) {
      v.copy(l.pos).project(this.v.camera);
      const vis = v.z < 1;
      l.el.style.display = vis ? '' : 'none';
      l.el.style.left = `${((v.x + 1) / 2) * rect.width}px`;
      l.el.style.top = `${((1 - v.y) / 2) * rect.height}px`;
    }
  }
}

export function formatNum(x) {
  if (!isFinite(x)) return '—';
  const a = Math.abs(x);
  const d = a >= 1000 ? 0 : a >= 100 ? 1 : a >= 1 ? 2 : 3;
  return x.toLocaleString('ru', { maximumFractionDigits: d, minimumFractionDigits: 0 });
}
