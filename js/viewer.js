import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { AnaglyphEffect } from 'three/addons/effects/AnaglyphEffect.js';
import { StereoEffect } from 'three/addons/effects/StereoEffect.js';

const BACKGROUNDS = {
  dark: 0x15191f,
  light: 0xe9ecef,
  grey: 0x5a6068,
  black: 0x000000,
};

export class Viewer {
  constructor(canvas) {
    this.canvas = canvas;
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
    r.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.localClippingEnabled = true;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.xr.enabled = true;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000);
    {
      // Сдвиг кадра по вертикали (см. applyInset) переживает любой пересчёт проекции.
      const cam = this.camera;
      const update = cam.updateProjectionMatrix.bind(cam);
      cam.updateProjectionMatrix = () => {
        update();
        if (this.shiftY) {
          cam.projectionMatrix.elements[9] -= this.shiftY;
          cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
        }
      };
    }
    this.camera.position.set(2, 1.5, 3);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;

    const pmrem = new THREE.PMREMGenerator(r);
    this.envStudio = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = this.envStudio;

    this.lights = new THREE.Group();
    this.scene.add(this.lights);
    this.sun = new THREE.DirectionalLight(0xffffff, 2);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.lights.add(this.sun, this.sun.target);
    this.hemi = new THREE.HemisphereLight(0xdfefff, 0x403a30, 0.6);
    this.lights.add(this.hemi);

    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.28 }));
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    this.scene.add(this.ground);

    // Сетка пола: тонкие линии, которые плавно гаснут к краям.
    this.grid = makeGridFloor();
    this.grid.visible = false;
    this.scene.add(this.grid);

    // Направление основного света: азимут и высота в градусах, сила — множитель пресета.
    this.light = { azimuth: 25, elevation: 62, power: 1, base: 1.6 };
    this.radius = 1;
    this.center = new THREE.Vector3();
    this.lightGizmo = makeLightGizmo();
    this.lightGizmo.visible = false;
    this.scene.add(this.lightGizmo);
    this.lightDrag = false;
    this._bindLightDrag();

    this.stand = new THREE.Group(); // ось «вверх» и автоповорот
    this.root = new THREE.Group();  // само содержимое
    this.stand.add(this.root);
    this.scene.add(this.stand);
    this.helpers = new THREE.Group(); // измерения и т. п. — без сечения
    this.scene.add(this.helpers);

    this.clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
    this.clip = { enabled: false, axis: 'y', value: 0.5, flip: false };

    this.mode = 'standard';
    this.origMaterials = new Map();
    this.extraObjects = [];
    this.mixer = null;
    this.actions = [];
    this.animSpeed = 1;
    this.timer = new THREE.Timer();
    this.frameCallbacks = new Set();
    this.autoRotate = false;
    this.upAxis = 'y';
    this.display = 'normal';
    this.pointScale = 1;
    this.heightColors = false;
    this.object = null;
    this.size = new THREE.Vector3(1, 1, 1);
    this.background = 'dark';
    this.lighting = 'gridstudio';

    this.anaglyph = new AnaglyphEffect(r);
    this.stereo = new StereoEffect(r);

    this.setBackground('dark');
    this.setLighting('gridstudio');
    this.resize();
    window.addEventListener('resize', () => this.resize());
    r.setAnimationLoop((t, frame) => this.tick(t, frame));
  }

  resize() {
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    if (this.renderer.xr.isPresenting || this.lockSize) return;
    this.renderer.setSize(w, h, false);
    this.anaglyph.setSize(w, h);
    this.stereo.setSize(w, h);
    // В собственном AR матрицы камеры задаёт ARCore.
    if (this.externalCamera) return;
    this.camera.aspect = w / h;
    this.applyInset(w, h);
  }

  /** Нижний отступ (px), который закрывает панель: центр сцены сдвигается выше. */
  setInset(px) { this.inset = px; this.resize(); }

  applyInset(w, h) {
    const inset = this.inset || 0;
    // Сдвигаем изображение вверх на половину высоты панели, не меняя масштаба:
    // центр сцены оказывается посередине свободной части экрана.
    this.camera.aspect = w / h;
    this.camera.clearViewOffset();
    this.shiftY = inset > 0 && this.display === 'normal' ? inset / h : 0;
    this.camera.updateProjectionMatrix();
  }

  tick(t, frame) {
    this.timer.update(t);
    const dt = Math.min(this.timer.getDelta(), 0.1);
    if (this.mixer) this.mixer.update(dt * this.animSpeed);
    this.modelUpdate?.(dt);
    if (this.autoRotate && !this.renderer.xr.isPresenting) this.stand.rotation.y += dt * 0.5;
    for (const cb of this.frameCallbacks) cb(dt, frame, t);
    if (!this.renderer.xr.isPresenting && !this.externalCamera) this.controls.update();
    this.render();
  }

  render(camera = this.camera) {
    if (this.renderer.xr.isPresenting || this.externalCamera) { this.renderer.render(this.scene, camera); return; }
    if (this.display === 'anaglyph') this.anaglyph.render(this.scene, camera);
    else if (this.display === 'stereo') this.stereo.render(this.scene, camera);
    else this.renderer.render(this.scene, camera);
  }

  clear() {
    this.stopAnimations();
    for (const o of this.extraObjects) o.parent?.remove(o);
    this.extraObjects = [];
    this.origMaterials.clear();
    while (this.root.children.length) {
      const c = this.root.children[0];
      this.root.remove(c);
      disposeTree(c);
    }
    this.helpers.clear();
    this.object = null;
    this.modelUpdate = null;
    this.mode = 'standard';
    this.heightColors = false;
    this.stand.rotation.set(0, 0, 0);
  }

  setObject(obj, { animations = [], upAxis = 'y' } = {}) {
    this.clear();
    this.object = obj;
    this.root.add(obj);
    obj.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        this.origMaterials.set(o, o.material);
      }
      if (o.isPoints) this.origMaterials.set(o, o.material);
    });
    this.isPointCloud = !hasMeshes(obj) && hasPoints(obj);
    this.setUpAxis(upAxis, false);
    if (animations.length) {
      this.mixer = new THREE.AnimationMixer(obj);
      this.actions = animations.map((clip) => this.mixer.clipAction(clip));
      this.actions[0].play();
    }
    this.applyClip();
    this.updatePointSize();
    this.frame();
  }

  // Ставит модель на «пол» по центру сцены.
  layout() {
    const obj = this.object;
    if (!obj) return;
    const ry = this.stand.rotation.y;
    this.stand.rotation.y = 0;
    this.root.position.set(0, 0, 0);
    this.stand.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(obj, true);
    if (!box.isEmpty()) {
      const c = box.getCenter(new THREE.Vector3());
      this.root.position.set(-c.x, -box.min.y, -c.z);
    }
    this.stand.updateMatrixWorld(true);
    this.box = new THREE.Box3().setFromObject(obj, true);
    if (this.box.isEmpty()) this.box.set(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5));
    this.size = this.box.getSize(new THREE.Vector3());
    this.stand.rotation.y = ry;
    this.stand.updateMatrixWorld(true);
  }

  frame() {
    this.layout();
    const size = this.size;
    const radius = Math.max(size.length() / 2, 1e-4);
    const vfov = THREE.MathUtils.degToRad(this.camera.fov);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * this.camera.aspect);
    // Вписываем габариты (а не описанную сферу) — модель занимает почти весь кадр.
    const fitH = size.y / 2 / Math.tan(vfov / 2);
    const fitW = Math.max(size.x, size.z) / 2 / Math.tan(hfov / 2);
    const dist = Math.max(fitH, fitW) * 1.35 + Math.max(size.x, size.z) / 2;
    const center = this.box.getCenter(new THREE.Vector3());
    this.camera.near = radius / 100;
    this.camera.far = radius * 100;
    this.camera.updateProjectionMatrix();
    this.camera.position.copy(center).add(new THREE.Vector3(0.35, 0.3, 1).normalize().multiplyScalar(dist));
    this.controls.target.copy(center);
    this.controls.minDistance = radius * 0.05;
    this.controls.maxDistance = radius * 20;
    this.controls.update();
    this.ground.scale.setScalar(radius * 8);
    this.ground.position.y = 0;
    this.ground.visible = !this.isPointCloud;
    this.setGrid(this.lighting === 'gridstudio' || this.gridForced);
    const s = this.sun;
    this.radius = radius;
    this.center.copy(center);
    this.grid.scale.setScalar(radius * 30);
    this.grid.material.uniforms.cell.value = niceStep(radius / 2.5);
    this.grid.material.uniforms.fade.value = radius * 5;
    this.updateSun();
    const cam = s.shadow.camera;
    cam.left = cam.bottom = -radius * 2;
    cam.right = cam.top = radius * 2;
    cam.near = radius * 0.1;
    cam.far = radius * 10;
    cam.updateProjectionMatrix();
    this.applyClip();
  }

  focusOn(point) {
    const off = this.camera.position.clone().sub(this.controls.target);
    const start = this.controls.target.clone();
    const startPos = this.camera.position.clone();
    const endPos = point.clone().add(off.multiplyScalar(0.6));
    let k = 0;
    const cb = (dt) => {
      k = Math.min(1, k + dt * 3);
      const e = 1 - Math.pow(1 - k, 3);
      this.controls.target.lerpVectors(start, point, e);
      this.camera.position.lerpVectors(startPos, endPos, e);
      if (k >= 1) this.frameCallbacks.delete(cb);
    };
    this.frameCallbacks.add(cb);
  }

  setUpAxis(axis, reframe = true) {
    this.upAxis = axis;
    this.root.rotation.set(axis === 'z' ? -Math.PI / 2 : 0, 0, 0);
    if (reframe && this.object) this.frame();
  }

  setBackground(kind) {
    this.background = kind;
    if (kind === 'transparent') { this.scene.background = null; this.renderer.setClearColor(0x000000, 0); }
    else if (kind === 'env') { this.scene.background = this.envStudio; this.scene.backgroundBlurriness = 0.35; }
    else if (kind === 'gradient') { this.scene.background = gradientTexture(); }
    else if (kind === 'studiograd') { this.scene.background = gradientTexture('#3a3b3f', '#17181b'); }
    else { this.scene.background = new THREE.Color(BACKGROUNDS[kind] ?? BACKGROUNDS.dark); }
    this.canvas.classList.toggle('checker', kind === 'transparent');
  }

  setLighting(preset) {
    this.lighting = preset;
    const r = this.renderer;
    const s = this.sun;
    s.visible = true;
    this.hemi.visible = true;
    this.scene.environment = this.envStudio;
    this.scene.environmentIntensity = 1;
    r.toneMappingExposure = 1;
    if (preset === 'studio') { s.intensity = 1.6; s.color.set(0xffffff); this.hemi.intensity = 0.3; }
    else if (preset === 'daylight') { s.intensity = 3.2; s.color.set(0xfff1dc); this.hemi.color.set(0xbfdcff); this.hemi.groundColor.set(0x6b5a40); this.hemi.intensity = 1.1; this.scene.environmentIntensity = 0.5; }
    else if (preset === 'dramatic') { s.intensity = 5; s.color.set(0xffd9a8); this.hemi.intensity = 0.05; this.scene.environmentIntensity = 0.12; r.toneMappingExposure = 0.9; }
    else if (preset === 'flat') { s.visible = false; this.hemi.intensity = 2.2; this.hemi.color.set(0xffffff); this.hemi.groundColor.set(0x888888); this.scene.environment = null; }
    else if (preset === 'night') { s.intensity = 1.2; s.color.set(0x8fb4ff); this.hemi.intensity = 0.15; this.scene.environmentIntensity = 0.25; r.toneMappingExposure = 0.8; }
    else if (preset === 'gridstudio') {
      // Тёмная студия: мягкий ключевой свет, немного отражений, сетка на полу и мягкая тень.
      s.intensity = 2.2; s.color.set(0xfff4e8);
      this.hemi.color.set(0xf2f4f8); this.hemi.groundColor.set(0x3a3836); this.hemi.intensity = 0.9;
      this.scene.environmentIntensity = 0.95;
      r.toneMappingExposure = 1.15;
    }
    const grid = preset === 'gridstudio';
    if (grid) this.setBackground('studiograd');
    else if (this.background === 'studiograd') this.setBackground('dark');
    this.setGrid(grid || this.gridForced);
    this.ground.material.opacity = grid ? 0.42 : 0.28;
    s.shadow.radius = grid ? 8 : 1;
    s.shadow.blurSamples = grid ? 16 : 8;
    this.light.base = s.intensity;
    s.intensity = this.light.base * this.light.power;
  }

  setGrid(on) { this.grid.visible = !!on && !this.isPointCloud; }

  /** Меняет направление и силу основного света. Углы в градусах. */
  setLight({ azimuth, elevation, power } = {}) {
    if (azimuth !== undefined) this.light.azimuth = ((azimuth % 360) + 360) % 360;
    if (elevation !== undefined) this.light.elevation = THREE.MathUtils.clamp(elevation, 3, 89);
    if (power !== undefined) this.light.power = power;
    this.sun.intensity = this.light.base * this.light.power;
    this.updateSun();
    this.onLightChange?.(this.light);
  }

  updateSun() {
    const { azimuth, elevation } = this.light;
    const a = THREE.MathUtils.degToRad(azimuth), e = THREE.MathUtils.degToRad(elevation);
    const d = this.radius * 3.2;
    const dir = new THREE.Vector3(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e));
    this.sun.position.copy(this.center).addScaledVector(dir, d);
    this.sun.target.position.copy(this.center);
    this.sun.target.updateMatrixWorld();
    // Значок «солнца» на сцене: шар на луче, направленном в центр модели.
    const g = this.lightGizmo;
    g.position.copy(this.center).addScaledVector(dir, this.radius * 0.95);
    g.scale.setScalar(this.radius * 0.07);
    const line = g.userData.line;
    line.geometry.setFromPoints([new THREE.Vector3(), dir.clone().multiplyScalar(-this.radius * 0.95 / g.scale.x)]);
  }

  /** Режим «двигать свет»: перетаскивание пальцем вращает свет, а не камеру. */
  setLightDrag(on) {
    this.lightDrag = on;
    this.controls.enableRotate = !on;
    this.lightGizmo.visible = on;
  }

  _bindLightDrag() {
    let last = null;
    const el = this.canvas;
    el.addEventListener('pointerdown', (e) => { if (this.lightDrag && e.isPrimary) last = { x: e.clientX, y: e.clientY }; });
    el.addEventListener('pointermove', (e) => {
      if (!this.lightDrag || !last || !e.isPrimary) return;
      const dx = e.clientX - last.x, dy = e.clientY - last.y;
      last = { x: e.clientX, y: e.clientY };
      // Азимут считается относительно камеры, чтобы свет шёл за пальцем.
      this.setLight({ azimuth: this.light.azimuth - dx * 0.5, elevation: this.light.elevation + dy * 0.35 });
    });
    const end = () => { last = null; };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  // Режимы отображения: standard, clay, xray, wireframe, normals, points, textureless
  setMode(mode) {
    this.mode = mode;
    for (const o of this.extraObjects) o.parent?.remove(o);
    this.extraObjects = [];
    const clay = new THREE.MeshStandardMaterial({ color: 0xd9d3c7, roughness: 0.85, metalness: 0 });
    const xray = new THREE.MeshBasicMaterial({ color: 0x59c9ff, transparent: true, opacity: 0.12, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
    const wire = new THREE.MeshBasicMaterial({ color: 0x9be7d8, wireframe: true });
    const normals = new THREE.MeshNormalMaterial();
    for (const [o, orig] of this.origMaterials) {
      if (!o.isMesh) continue;
      const list = Array.isArray(orig) ? orig : [orig];
      const pick = (m) => {
        // Часть, скрытая в редакторе, остаётся скрытой в любом режиме.
        if (m.visible === false) return m;
        switch (mode) {
          case 'clay': return clay;
          case 'xray': return xray;
          case 'wireframe': return wire;
          case 'normals': return normals;
          case 'textureless': {
            const c = new THREE.MeshStandardMaterial({ color: m.color ? m.color.clone() : 0xcccccc, roughness: m.roughness ?? 0.6, metalness: m.metalness ?? 0, side: m.side, vertexColors: m.vertexColors });
            return c;
          }
          default: return m;
        }
      };
      if (mode === 'points') {
        // Сетка прячется, вместо неё рисуются её вершины.
        o.material = new THREE.MeshBasicMaterial({ visible: false });
        const p = new THREE.Points(o.geometry, new THREE.PointsMaterial({ color: 0xffc56b, size: 2, sizeAttenuation: false }));
        o.add(p);
        this.extraObjects.push(p);
        continue;
      }
      const mats = list.map(pick);
      o.material = Array.isArray(orig) ? mats : mats[0];
    }
    this.applyClip();
  }

  setClip(opts) {
    Object.assign(this.clip, opts);
    this.applyClip();
  }

  applyClip() {
    const { enabled, axis, value, flip } = this.clip;
    const planes = enabled ? [this.clipPlane] : [];
    if (enabled && this.box) {
      const min = this.box.min[axis];
      const max = this.box.max[axis];
      const pos = min + (max - min) * value;
      const n = new THREE.Vector3();
      n[axis] = flip ? 1 : -1;
      this.clipPlane.set(n, flip ? -pos : pos);
    }
    const apply = (m) => {
      if (!m) return;
      m.clippingPlanes = planes;
      if (enabled && m.side !== THREE.DoubleSide && !m.isPointsMaterial) { m.userData.prevSide ??= m.side; m.side = THREE.DoubleSide; }
      else if (!enabled && m.userData.prevSide !== undefined) { m.side = m.userData.prevSide; delete m.userData.prevSide; }
      m.needsUpdate = true;
    };
    this.root.traverse((o) => {
      if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(apply);
    });
  }

  // --- Облака точек ---
  updatePointSize() {
    if (!this.object) return;
    const box = new THREE.Box3().setFromObject(this.object);
    const diag = box.getSize(new THREE.Vector3()).length() || 1;
    this.root.traverse((o) => {
      if (o.isPoints && o.material.isPointsMaterial) {
        o.material.sizeAttenuation = true;
        o.material.size = (diag / 700) * this.pointScale;
      }
    });
  }

  setPointScale(v) { this.pointScale = v; this.updatePointSize(); }

  setHeightColors(on) {
    this.heightColors = on;
    this.stand.updateMatrixWorld(true);
    this.root.traverse((o) => {
      if (!o.isPoints) return;
      const g = o.geometry;
      if (on) {
        if (!g.userData.origColor && g.attributes.color) g.userData.origColor = g.attributes.color;
        const pos = g.attributes.position;
        const v = new THREE.Vector3();
        const ys = new Float32Array(pos.count);
        let min = Infinity, max = -Infinity;
        for (let i = 0; i < pos.count; i++) {
          v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
          ys[i] = v.y; if (v.y < min) min = v.y; if (v.y > max) max = v.y;
        }
        const col = new Float32Array(pos.count * 3);
        const c = new THREE.Color();
        for (let i = 0; i < pos.count; i++) {
          const t = (ys[i] - min) / (max - min || 1);
          c.setHSL(0.66 - 0.66 * t, 0.85, 0.5);
          col.set([c.r, c.g, c.b], i * 3);
        }
        g.setAttribute('color', new THREE.BufferAttribute(col, 3));
        o.material.vertexColors = true;
      } else if (g.userData.origColor) {
        g.setAttribute('color', g.userData.origColor);
      } else {
        g.deleteAttribute('color');
        o.material.vertexColors = false;
      }
      o.material.needsUpdate = true;
    });
  }

  // --- Анимации ---
  playAnimation(i) {
    if (!this.mixer) return;
    this.actions.forEach((a, j) => { if (j === i) a.reset().play(); else a.stop(); });
    this.mixer.timeScale = 1;
  }
  pauseAnimations(paused) { if (this.mixer) this.mixer.timeScale = paused ? 0 : 1; }
  stopAnimations() { if (this.mixer) { this.mixer.stopAllAction(); this.mixer = null; } this.actions = []; }

  // --- Снимок кадра ---
  async snapshot({ width, height, transparent = false, type = 'image/png' } = {}) {
    const r = this.renderer;
    const oldSize = r.getSize(new THREE.Vector2());
    const oldRatio = r.getPixelRatio();
    const oldBg = this.scene.background;
    const oldAspect = this.camera.aspect;
    const groundVis = this.ground.visible;
    const gridVis = this.grid.visible;
    const gizmoVis = this.lightGizmo.visible;
    this.lightGizmo.visible = false;
    if (transparent) { this.scene.background = null; r.setClearColor(0, 0); this.ground.visible = false; this.grid.visible = false; }
    r.setPixelRatio(1);
    r.setSize(width, height, false);
    this.camera.clearViewOffset();
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    r.render(this.scene, this.camera);
    const blob = await new Promise((res) => this.canvas.toBlob(res, type, 0.95));
    this.scene.background = oldBg;
    this.ground.visible = groundVis;
    this.grid.visible = gridVis;
    this.lightGizmo.visible = gizmoVis;
    r.setPixelRatio(oldRatio);
    r.setSize(oldSize.x, oldSize.y, false);
    this.camera.aspect = oldAspect;
    this.applyInset(oldSize.x, oldSize.y);
    return blob;
  }

  modelMeshes() {
    const list = [];
    this.root.traverse((o) => { if ((o.isMesh || o.isPoints) && o.visible) list.push(o); });
    return list;
  }
}

function niceStep(x) {
  const p = Math.pow(10, Math.floor(Math.log10(x)));
  const m = x / p;
  return (m < 2 ? 1 : m < 5 ? 2 : 5) * p;
}

function makeGridFloor() {
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      cell: { value: 1 },
      fade: { value: 10 },
      color: { value: new THREE.Color(0xd8dce3) },
    },
    vertexShader: `
      varying vec3 vWorld;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: `
      uniform float cell; uniform float fade; uniform vec3 color;
      varying vec3 vWorld;
      float lines(vec2 p, float size) {
        vec2 g = abs(fract(p / size - 0.5) - 0.5) / fwidth(p / size);
        return 1.0 - min(min(g.x, g.y), 1.0);
      }
      void main() {
        float minor = lines(vWorld.xz, cell) * 0.35;
        float major = lines(vWorld.xz, cell * 5.0);
        float a = max(minor, major);
        float d = length(vWorld.xz);
        a *= 1.0 - smoothstep(fade * 0.25, fade, d);
        if (a < 0.01) discard;
        gl_FragColor = vec4(color, a * 0.55);
      }`,
  });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
  m.rotation.x = -Math.PI / 2;
  m.position.y = 0.0001;
  m.renderOrder = -1;
  return m;
}

function makeLightGizmo() {
  const g = new THREE.Group();
  const sun = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial({ color: 0xffd27a, depthTest: false }));
  const halo = new THREE.Mesh(new THREE.SphereGeometry(1.7, 24, 16), new THREE.MeshBasicMaterial({ color: 0xffb547, transparent: true, opacity: 0.25, depthTest: false }));
  const line = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineDashedMaterial({ color: 0xffb547, dashSize: 0.6, gapSize: 0.4, depthTest: false }));
  sun.renderOrder = halo.renderOrder = line.renderOrder = 20;
  g.add(halo, sun, line);
  g.userData.line = line;
  return g;
}

function hasMeshes(o) { let f = false; o.traverse((c) => { if (c.isMesh) f = true; }); return f; }
function hasPoints(o) { let f = false; o.traverse((c) => { if (c.isPoints) f = true; }); return f; }

const _grads = {};
function gradientTexture(top = '#2f3a4b', bottom = '#0c0f14') {
  const key = top + bottom;
  if (_grads[key]) return _grads[key];
  const c = document.createElement('canvas');
  c.width = 4; c.height = 256;
  const g = c.getContext('2d');
  const gr = g.createLinearGradient(0, 0, 0, 256);
  gr.addColorStop(0, top);
  gr.addColorStop(1, bottom);
  g.fillStyle = gr; g.fillRect(0, 0, 4, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  _grads[key] = t;
  return t;
}

export function disposeTree(obj) {
  obj.traverse((o) => {
    o.geometry?.dispose?.();
    const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
    for (const m of mats) {
      for (const k in m) if (m[k]?.isTexture) m[k].dispose();
      m.dispose?.();
    }
  });
}

// Площадь поверхности, объём (мм² / мм³ в единицах файла), треугольники, вершины.
export function computeStats(root, stand) {
  stand?.updateMatrixWorld(true);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const ab = new THREE.Vector3(), ac = new THREE.Vector3();
  let area = 0, volume = 0, tris = 0, verts = 0, points = 0, meshes = 0;
  const inv = new THREE.Matrix4();
  if (stand) inv.copy(stand.matrixWorld).invert();
  root.traverse((o) => {
    if (o.isPoints && o.geometry?.attributes.position) { points += o.geometry.attributes.position.count; return; }
    if (!o.isMesh || !o.geometry?.attributes.position) return;
    meshes++;
    const g = o.geometry;
    const pos = g.attributes.position;
    const idx = g.index;
    const m = new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld);
    verts += pos.count;
    const n = idx ? idx.count : pos.count;
    for (let i = 0; i + 2 < n; i += 3) {
      const i0 = idx ? idx.getX(i) : i, i1 = idx ? idx.getX(i + 1) : i + 1, i2 = idx ? idx.getX(i + 2) : i + 2;
      a.fromBufferAttribute(pos, i0).applyMatrix4(m);
      b.fromBufferAttribute(pos, i1).applyMatrix4(m);
      c.fromBufferAttribute(pos, i2).applyMatrix4(m);
      ab.subVectors(b, a); ac.subVectors(c, a);
      area += ab.cross(ac).length() / 2;
      volume += a.dot(b.clone().cross(c)) / 6;
      tris++;
    }
  });
  return { area, volume: Math.abs(volume), tris, verts, points, meshes };
}
