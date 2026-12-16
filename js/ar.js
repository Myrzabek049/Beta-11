import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';

/**
 * Дополненная реальность. Два способа работы:
 *  - в приложении для Android — собственный AR «Орбиты»: ARCore показывает камеру и ищет поверхности,
 *    а модели рисует этот же three.js поверх изображения (мост OrbitaAndroid.ar*);
 *  - в браузере — WebXR (Chrome на Android с ARCore).
 * Ставит любое количество объектов на найденные поверхности.
 */
const android = window.OrbitaAndroid;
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
    this._nativeTick = () => this.updateNative();
    this.native = false;
    this.bindUI();
  }

  /** Есть ли собственный AR (в APK с ARCore). */
  static nativeSupported() {
    try { return !!android?.arSupported && android.arSupported(); } catch { return false; }
  }

  static async supported() {
    if (ARSession.nativeSupported()) return true;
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
    if (u.photo) u.photo.onclick = () => this.photo();
    // В собственном AR касание экрана: выбрать объект под пальцем или поставить новый.
    const c = this.v.canvas;
    let down = null;
    c.addEventListener('pointerdown', (e) => { if (this.native) down = { x: e.clientX, y: e.clientY }; });
    c.addEventListener('pointerup', (e) => {
      if (!this.native || !down) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      down = null;
      if (moved > 12) return;
      const rect = c.getBoundingClientRect();
      this.onSelect(new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1));
    });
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
    if (ARSession.nativeSupported()) return this.startNative(catalog);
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
    if (u.photo) u.photo.hidden = true;
    this.prepareScene();
    const v = this.v;
    v.renderer.xr.setReferenceSpaceType('local');
    await v.renderer.xr.setSession(session);
    this.viewerSpace = await session.requestReferenceSpace('viewer');
    this.hitSource = await session.requestHitTestSource({ space: this.viewerSpace });
    session.addEventListener('select', () => this.onSelect());
    session.addEventListener('end', () => this.cleanup());
    v.frameCallbacks.add(this._tick);
    this.status();
  }

  /** Прячет всё лишнее сцены и добавляет мир AR. */
  prepareScene() {
    const v = this.v;
    const r = v.renderer;
    this.saved = {
      bg: v.scene.background, stand: v.stand.visible, ground: v.ground.visible, helpers: v.helpers.visible, display: v.display,
      grid: v.grid.visible, groundPos: v.ground.position.clone(), groundScale: v.ground.scale.clone(),
      clear: r.getClearColor(new THREE.Color()), clearAlpha: r.getClearAlpha(),
    };
    v.scene.background = null;
    r.setClearColor(0x000000, 0);
    v.stand.visible = false;
    v.helpers.visible = false;
    v.display = 'normal';
    v.setLightDrag(false);
    v.grid.visible = false;
    v.scene.add(this.world, this.reticle);
    // Тень под объектами на реальном полу.
    v.ground.visible = true;
    v.ground.scale.setScalar(20);
    v.ground.position.y = -1000;
  }

  // ---------- Собственный AR (APK) ----------

  async startNative(catalog) {
    this.catalog = catalog;
    this.current = 0;
    const u = this.ui;
    const v = this.v;
    this.renderChooser();
    this.ui.status.textContent = 'Запускаю камеру…';
    await new Promise((resolve, reject) => {
      window.orbitaARStatus = (state, message) => {
        if (state === 'running') resolve();
        else if (state === 'permission') this.ui.status.textContent = message;
        else if (state === 'install') reject(Object.assign(new Error(message), { install: true }));
        else if (state === 'unsupported' || state === 'error') reject(new Error(message));
      };
      android.arStart();
    });
    window.orbitaARStatus = (state, message) => {
      if (state === 'error' && this.native) { this.ui.status.textContent = message; }
    };
    window.orbitaARPhoto = (ok) => this.ui.toast?.(ok ? 'Фото сохранено в «Галерея → Орбита 3D»' : 'Не удалось сохранить фото');
    this.native = true;
    this.session = 'native';
    document.documentElement.classList.add('native-ar');
    u.overlay.hidden = false;
    if (u.photo) u.photo.hidden = false;
    this.prepareScene();
    const cam = v.camera;
    this.savedCam = { pos: cam.position.clone(), quat: cam.quaternion.clone(), near: cam.near, far: cam.far, controls: v.controls.enabled };
    v.externalCamera = true;
    v.controls.enabled = false;
    cam.matrixAutoUpdate = false;
    cam.clearViewOffset();
    v.lockSize = false;
    v.resize();
    v.frameCallbacks.add(this._nativeTick);
    this.status();
  }

  updateNative() {
    let st;
    try { st = JSON.parse(android.arState()); } catch { return; }
    const v = this.v;
    const cam = v.camera;
    for (const it of this.items) it.userData.animate?.();
    if (!st.tracking) {
      this.reticle.visible = false;
      this.ui.place.disabled = true;
      this.trackingLost = true;
      this.ui.status.textContent = st.reason || 'Медленно поводите телефоном по сторонам';
      // Пока трекинга нет, объекты не рисуем, чтобы они не «висели» в случайном месте.
      this.world.visible = false;
      return;
    }
    this.world.visible = true;
    cam.matrix.fromArray(st.view).invert();
    cam.matrix.decompose(cam.position, cam.quaternion, cam.scale);
    cam.updateMatrixWorld(true);
    cam.projectionMatrix.fromArray(st.proj);
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
    if (st.hit) {
      this.reticle.visible = true;
      this.reticle.matrix.fromArray(st.hit);
      if (!this.items.length) v.ground.position.setFromMatrixPosition(this.reticle.matrix);
    } else this.reticle.visible = false;
    this.ui.place.disabled = !this.reticle.visible;
    if (this.trackingLost || this.lastPlanes !== !!st.planes) {
      this.trackingLost = false;
      this.lastPlanes = !!st.planes;
      this.status(st.planes);
    }
  }

  /** Фото: кадр камеры + модели. Слой с моделями берём с холста, камеру добавляет Android. */
  photo() {
    if (!this.native) return;
    const v = this.v;
    const vis = this.reticle.visible;
    this.reticle.visible = false;
    v.renderer.render(v.scene, v.camera);
    const data = v.canvas.toDataURL('image/png');
    this.reticle.visible = vis;
    android.arPhoto(data.slice(data.indexOf(',') + 1));
    const f = document.createElement('div');
    f.className = 'ar-flash';
    document.body.appendChild(f);
    setTimeout(() => f.remove(), 400);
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

  onSelect(ndc = new THREE.Vector2(0, 0)) {
    // Касание экрана: сначала пробуем выбрать уже поставленный объект.
    const cam = this.native ? this.v.camera : this.v.renderer.xr.getCamera();
    this.ray.setFromCamera(ndc, cam);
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
    const cam = this.native ? this.v.camera : this.v.renderer.xr.getCamera();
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

  status(planes = true) {
    const n = this.items.length;
    this.ui.status.textContent = n ? `Объектов на сцене: ${n}. Коснитесь объекта, чтобы изменить его.`
      : planes ? 'Наведите кружок на пол или стол и нажмите «Поставить»' : 'Медленно поводите телефоном, чтобы найти пол или стол';
  }

  end() {
    if (this.native) {
      try { android.arStop(); } catch { /* ignore */ }
      this.cleanup();
      return;
    }
    this.session?.end();
  }

  cleanup() {
    const v = this.v;
    v.frameCallbacks.delete(this._tick);
    v.frameCallbacks.delete(this._nativeTick);
    if (this.native) {
      this.native = false;
      document.documentElement.classList.remove('native-ar');
      const cam = v.camera;
      const sc = this.savedCam;
      cam.matrixAutoUpdate = true;
      cam.scale.set(1, 1, 1);
      if (sc) { cam.position.copy(sc.pos); cam.quaternion.copy(sc.quat); v.controls.enabled = sc.controls; }
      v.externalCamera = false;
      this.world.visible = true;
    }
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
      v.ground.visible = s.ground;
      v.ground.position.copy(s.groundPos);
      v.ground.scale.copy(s.groundScale);
      v.renderer.setClearColor(s.clear, s.clearAlpha);
      this.saved = null;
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
