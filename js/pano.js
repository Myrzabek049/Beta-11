import * as THREE from 'three';

/** Просмотр фото и видео 360° (равнопромежуточная проекция). */
export class PanoViewer {
  constructor(viewer) {
    this.v = viewer;
    this.active = false;
    this.mesh = null;
    this.gyro = false;
    this.orient = null;
    this.screenAngle = 0;
    this._onOrient = (e) => { this.orient = e; };
    this._onScreen = () => { this.screenAngle = screen.orientation?.angle || window.orientation || 0; };
    this._tick = () => this.update();
  }

  async open(source, { video = false } = {}) {
    this.close();
    let tex;
    if (video) {
      const el = document.createElement('video');
      el.src = typeof source === 'string' ? source : URL.createObjectURL(source);
      el.loop = true; el.muted = true; el.playsInline = true; el.crossOrigin = 'anonymous';
      await el.play().catch(() => {});
      this.video = el;
      tex = new THREE.VideoTexture(el);
    } else if (source instanceof HTMLCanvasElement) {
      tex = new THREE.CanvasTexture(source);
    } else {
      const url = typeof source === 'string' ? source : URL.createObjectURL(source);
      tex = await new THREE.TextureLoader().loadAsync(url);
    }
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    const geo = new THREE.SphereGeometry(50, 96, 64);
    geo.scale(-1, 1, 1);
    this.mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex }));
    const v = this.v;
    this.saved = {
      pos: v.camera.position.clone(), target: v.controls.target.clone(), fov: v.camera.fov,
      near: v.camera.near, far: v.camera.far, rotate: v.controls.rotateSpeed, pan: v.controls.enablePan,
      zoom: v.controls.enableZoom, minD: v.controls.minDistance, maxD: v.controls.maxDistance, bg: v.scene.background,
    };
    v.stand.visible = false;
    v.ground.visible = false;
    v.helpers.visible = false;
    v.setLightDrag(false);
    v.grid.visible = false;
    v.scene.add(this.mesh);
    v.camera.position.set(0, 0, 0.01);
    v.controls.target.set(0, 0, 0);
    v.controls.minDistance = 0.01; v.controls.maxDistance = 0.01;
    v.controls.rotateSpeed = -0.35;
    v.controls.enablePan = false;
    v.controls.enableZoom = false;
    v.camera.near = 0.001; v.camera.far = 200; v.camera.fov = 75;
    v.camera.updateProjectionMatrix();
    this.active = true;
    this._wheel = (e) => { e.preventDefault(); this.zoom(e.deltaY > 0 ? 4 : -4); };
    v.canvas.addEventListener('wheel', this._wheel, { passive: false });
    this._pinch = pinchZoom(v.canvas, (d) => this.zoom(d));
    v.frameCallbacks.add(this._tick);
  }

  zoom(d) {
    const c = this.v.camera;
    c.fov = THREE.MathUtils.clamp(c.fov + d, 30, 100);
    c.updateProjectionMatrix();
  }

  async setGyro(on) {
    if (on && typeof DeviceOrientationEvent?.requestPermission === 'function') {
      const p = await DeviceOrientationEvent.requestPermission().catch(() => 'denied');
      if (p !== 'granted') return false;
    }
    this.gyro = on;
    if (on) {
      window.addEventListener('deviceorientation', this._onOrient);
      window.addEventListener('orientationchange', this._onScreen);
      this._onScreen();
      this.v.controls.enabled = false;
    } else {
      window.removeEventListener('deviceorientation', this._onOrient);
      window.removeEventListener('orientationchange', this._onScreen);
      this.v.controls.enabled = true;
      this.orient = null;
    }
    return true;
  }

  update() {
    if (!this.gyro || !this.orient || this.orient.alpha == null) return;
    const { alpha, beta, gamma } = this.orient;
    const q = deviceQuaternion(
      THREE.MathUtils.degToRad(alpha), THREE.MathUtils.degToRad(beta),
      THREE.MathUtils.degToRad(gamma), THREE.MathUtils.degToRad(this.screenAngle));
    this.v.camera.quaternion.copy(q);
  }

  close() {
    if (!this.active) return;
    const v = this.v;
    this.setGyro(false);
    v.frameCallbacks.delete(this._tick);
    v.canvas.removeEventListener('wheel', this._wheel);
    this._pinch?.();
    v.scene.remove(this.mesh);
    this.mesh.material.map?.dispose();
    this.mesh.geometry.dispose();
    this.mesh = null;
    if (this.video) { this.video.pause(); this.video.src = ''; this.video = null; }
    const s = this.saved;
    v.camera.position.copy(s.pos); v.controls.target.copy(s.target);
    v.camera.fov = s.fov; v.camera.near = s.near; v.camera.far = s.far; v.camera.updateProjectionMatrix();
    Object.assign(v.controls, { rotateSpeed: s.rotate, enablePan: s.pan, enableZoom: s.zoom, minDistance: s.minD, maxDistance: s.maxD });
    v.stand.visible = true;
    v.helpers.visible = true;
    v.ground.visible = !v.isPointCloud;
    v.setGrid(v.lighting === 'gridstudio' || v.gridForced);
    v.display = 'normal';
    this.active = false;
  }
}

const zee = new THREE.Vector3(0, 0, 1);
const euler = new THREE.Euler();
const q0 = new THREE.Quaternion();
const q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5)); // −90° вокруг X
function deviceQuaternion(alpha, beta, gamma, orient) {
  const q = new THREE.Quaternion();
  euler.set(beta, alpha, -gamma, 'YXZ');
  q.setFromEuler(euler);
  q.multiply(q1);
  q.multiply(q0.setFromAxisAngle(zee, -orient));
  return q;
}

function pinchZoom(el, cb) {
  const pts = new Map();
  let last = 0;
  const down = (e) => { pts.set(e.pointerId, e); };
  const move = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, e);
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (last) cb((last - d) * 0.15);
      last = d;
    }
  };
  const up = (e) => { pts.delete(e.pointerId); last = 0; };
  el.addEventListener('pointerdown', down);
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  return () => {
    el.removeEventListener('pointerdown', down);
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
  };
}

/** Демо-панорама, нарисованная кодом: небо, горы, сетка пола. */
export function demoPanorama() {
  const c = document.createElement('canvas');
  c.width = 4096; c.height = 2048;
  const g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 1024);
  sky.addColorStop(0, '#0b1b3a'); sky.addColorStop(0.6, '#3b5b8f'); sky.addColorStop(1, '#f2a65a');
  g.fillStyle = sky; g.fillRect(0, 0, 4096, 1024);
  g.fillStyle = '#fff';
  for (let i = 0; i < 400; i++) { const x = (i * 7919) % 4096, y = (i * 104729) % 600; g.globalAlpha = ((i * 31) % 100) / 140; g.fillRect(x, y, 3, 3); }
  g.globalAlpha = 1;
  // горы
  for (const [h, col, seed] of [[260, '#3a3550', 1], [180, '#262338', 2]]) {
    g.fillStyle = col; g.beginPath(); g.moveTo(0, 1024);
    for (let x = 0; x <= 4096; x += 16) {
      const y = 1024 - h * (0.55 + 0.25 * Math.sin(x / 300 * seed + seed) + 0.2 * Math.sin(x / 97 + seed * 3));
      g.lineTo(x, y);
    }
    g.lineTo(4096, 1024); g.fill();
  }
  const floor = g.createLinearGradient(0, 1024, 0, 2048);
  floor.addColorStop(0, '#1d1b24'); floor.addColorStop(1, '#0d0c11');
  g.fillStyle = floor; g.fillRect(0, 1024, 4096, 1024);
  g.strokeStyle = 'rgba(255,181,71,0.35)'; g.lineWidth = 2;
  for (let x = 0; x <= 4096; x += 128) { g.beginPath(); g.moveTo(x, 1024); g.lineTo(x, 2048); g.stroke(); }
  for (let i = 1; i < 12; i++) { const y = 1024 + 1024 * (1 - 1 / (1 + i * 0.35)); g.beginPath(); g.moveTo(0, y); g.lineTo(4096, y); g.stroke(); }
  g.fillStyle = '#ffb547'; g.font = 'bold 72px sans-serif'; g.textAlign = 'center';
  ['С', 'В', 'Ю', 'З'].forEach((t, i) => g.fillText(t, 1024 * i + 512, 980));
  // солнце
  const sun = g.createRadialGradient(3000, 820, 10, 3000, 820, 160);
  sun.addColorStop(0, '#fff6d8'); sun.addColorStop(1, 'rgba(255,200,120,0)');
  g.fillStyle = sun; g.fillRect(2800, 620, 400, 400);
  return c;
}
