import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';

/**
 * Дополненная реальность через WebXR (Chrome на Android с ARCore).
 * Ставит любое количество объектов на найденные поверхности.
 */
export class ARSession {
  constructor(viewer, ui) {
    this.v = viewer;
    this.ui = ui; // { overlay, status, chooser, place, edit, scale, rot, move, del, deselect, exit, toast }
    this.session = null;
    this.items = [];
    this.selected = null;
    this.catalog = []; // [{ name, make: () => Object3D }]
    this.current = 0;
    this.world = new THREE.Group();
    this.reticle = makeReticle();
    this.reticle.visible = false;
    this.ray = new THREE.Raycaster();
    this._tick = (dt, frame) => this.update(frame);
    this.bindUI();
  }

  static async supported() {
    try { return !!navigator.xr && await navigator.xr.isSessionSupported('immersive-ar'); } catch { return false; }
  }

  bindUI() {
    const u = this.ui;
    // Касания по кнопкам оверлея не должны ставить объект.
    u.overlay.addEventListener('beforexrselect', (e) => e.preventDefault());
    u.exit.onclick = () => this.end();
    u.place.onclick = () => this.place();
    u.deselect.onclick = () => this.select(null);
    u.del.onclick = () => {
      if (!this.selected) return;
      this.world.remove(this.selected);
      this.items = this.items.filter((i) => i !== this.selected);
      this.select(null);
      this.status();
    };
    u.move.onclick = () => {
      if (this.selected && this.reticle.visible) this.selected.position.setFromMatrixPosition(this.reticle.matrix);
    };
    u.scale.oninput = () => {
      if (!this.selected) return;
      const s = this.selected.userData.baseScale * Math.pow(2, +u.scale.value);
      this.selected.scale.setScalar(s);
    };
    u.rot.oninput = () => { if (this.selected) this.selected.rotation.y = THREE.MathUtils.degToRad(+u.rot.value); };
  }

  renderChooser() {
    const c = this.ui.chooser;
    c.innerHTML = '';
    this.catalog.forEach((it, i) => {
      const b = document.createElement('button');
      b.textContent = it.name;
      b.className = i === this.current ? 'on' : '';
      b.onclick = () => { this.current = i; this.renderChooser(); };
      c.appendChild(b);
    });
  }

  async start(catalog) {
    if (!(await ARSession.supported())) {
      throw new Error('На этом устройстве или в этом браузере нет WebXR AR. Нужен Chrome на Android с «Сервисами Google Play для AR» и открытие сайта по HTTPS.');
    }
    this.catalog = catalog;
    this.current = 0;
    const u = this.ui;
    u.overlay.hidden = false;
    this.renderChooser();
    const session = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['hit-test'],
      optionalFeatures: ['dom-overlay', 'local-floor', 'light-estimation', 'anchors'],
      domOverlay: { root: u.overlay },
    });
    this.session = session;
    const v = this.v;
    this.saved = { bg: v.scene.background, stand: v.stand.visible, ground: v.ground.visible, helpers: v.helpers.visible, display: v.display };
    v.scene.background = null;
    v.stand.visible = false;
    v.helpers.visible = false;
    v.display = 'normal';
    v.setLightDrag(false);
    this.saved.grid = v.grid.visible;
    v.grid.visible = false;
    v.scene.add(this.world, this.reticle);
    // Тень под объектами на реальном полу.
    v.ground.visible = true;
    v.ground.scale.setScalar(20);
    v.ground.position.y = -1000;
    v.renderer.xr.setReferenceSpaceType('local');
    await v.renderer.xr.setSession(session);
    this.viewerSpace = await session.requestReferenceSpace('viewer');
    this.hitSource = await session.requestHitTestSource({ space: this.viewerSpace });
    session.addEventListener('select', () => this.onSelect());
    session.addEventListener('end', () => this.cleanup());
    v.frameCallbacks.add(this._tick);
    this.status();
  }

  update(frame) {
    if (!frame || !this.hitSource) return;
    const ref = this.v.renderer.xr.getReferenceSpace();
    const hits = frame.getHitTestResults(this.hitSource);
    if (hits.length) {
      const pose = hits[0].getPose(ref);
      this.reticle.visible = true;
      this.reticle.matrix.fromArray(pose.transform.matrix);
      if (!this.items.length) this.v.ground.position.setFromMatrixPosition(this.reticle.matrix);
    } else this.reticle.visible = false;
    for (const it of this.items) it.userData.animate?.();
    this.ui.place.disabled = !this.reticle.visible;
  }

  onSelect() {
    // Касание экрана: сначала пробуем выбрать уже поставленный объект.
    const cam = this.v.renderer.xr.getCamera();
    this.ray.setFromCamera(new THREE.Vector2(0, 0), cam);
    const hit = this.ray.intersectObjects(this.items, true)[0];
    if (hit) {
      let o = hit.object;
      while (o.parent && o.parent !== this.world) o = o.parent;
      this.select(o);
      return;
    }
    if (!this.selected) this.place();
  }

  place() {
    if (!this.reticle.visible || !this.catalog.length) return;
    const entry = this.catalog[this.current];
    const obj = entry.make();
    const holder = new THREE.Group();
    holder.add(obj);
    holder.position.setFromMatrixPosition(this.reticle.matrix);
    // Поворачиваем лицом к камере.
    const cam = this.v.renderer.xr.getCamera();
    const camPos = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
    holder.rotation.y = Math.atan2(camPos.x - holder.position.x, camPos.z - holder.position.z);
    holder.userData.baseScale = 1;
    holder.userData.animate = obj.userData.animate;
    this.world.add(holder);
    this.items.push(holder);
    if (this.items.length === 1) this.v.ground.position.y = holder.position.y;
    this.select(holder);
    this.status();
  }

  select(o) {
    this.selected = o;
    const u = this.ui;
    u.edit.hidden = !o;
    u.place.hidden = !!o;
    if (o) {
      u.scale.value = Math.log2(o.scale.x / o.userData.baseScale) || 0;
      u.rot.value = Math.round(THREE.MathUtils.radToDeg(o.rotation.y));
    }
  }

  status() {
    const n = this.items.length;
    this.ui.status.textContent = n ? `Объектов на сцене: ${n}. Коснитесь объекта, чтобы изменить его.` : 'Наведите камеру на пол или стол, затем нажмите «Поставить»';
  }

  end() { this.session?.end(); }

  cleanup() {
    const v = this.v;
    v.frameCallbacks.delete(this._tick);
    this.hitSource?.cancel?.();
    this.hitSource = null;
    v.scene.remove(this.world, this.reticle);
    this.world.clear();
    this.items = [];
    this.select(null);
    const s = this.saved;
    if (s) {
      v.scene.background = s.bg;
      v.stand.visible = s.stand;
      v.helpers.visible = s.helpers;
      v.display = s.display;
      v.grid.visible = s.grid;
    }
    this.ui.overlay.hidden = true;
    this.session = null;
    setTimeout(() => { v.resize(); v.frame(); }, 50);
  }
}

function makeReticle() {
  const g = new THREE.RingGeometry(0.07, 0.09, 40).rotateX(-Math.PI / 2);
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0xffb547 }));
  const dot = new THREE.Mesh(new THREE.CircleGeometry(0.012, 16).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xffffff }));
  m.add(dot);
  m.matrixAutoUpdate = false;
  return m;
}

/**
 * Копия текущей модели для AR с масштабом в метрах.
 * @param {'real'|'fit'} sizing real — считать единицы файла миллиметрами (или метрами для glTF), fit — вписать в 40 см.
 */
export function arCopyOfModel(viewer, { sizing = 'fit', unitToMeters = 0.001 } = {}) {
  const src = viewer.object;
  const copy = cloneSkinned(src);
  const wrap = new THREE.Group();
  const inner = new THREE.Group();
  inner.rotation.copy(viewer.root.rotation);
  inner.add(copy);
  wrap.add(inner);
  wrap.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(wrap, true);
  const size = box.getSize(new THREE.Vector3());
  let s;
  if (sizing === 'real') s = unitToMeters;
  else s = 0.4 / Math.max(size.x, size.y, size.z, 1e-6);
  const c = box.getCenter(new THREE.Vector3());
  inner.position.set(-c.x, -box.min.y, -c.z);
  const outer = new THREE.Group();
  outer.add(wrap);
  wrap.scale.setScalar(s);
  // Анимации копии
  if (viewer.actions?.length) {
    const mixer = new THREE.AnimationMixer(copy);
    const clip = viewer.actions.find((a) => a.isRunning())?.getClip() || viewer.actions[0].getClip();
    mixer.clipAction(clip).play();
    const timer = new THREE.Timer();
    outer.userData.animate = () => { timer.update(); mixer.update(Math.min(timer.getDelta(), 0.1)); };
  }
  outer.traverse((o) => { if (o.isMesh) o.castShadow = true; });
  return outer;
}
