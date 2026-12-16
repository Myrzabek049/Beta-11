import * as THREE from 'three';

/** Материал с хромакеем: вырезает заданный цвет фона (обычно зелёный) из видео. */
export function chromaMaterial(texture, { key = '#00ff00', similarity = 0.32, smoothness = 0.08 } = {}) {
  return new THREE.ShaderMaterial({
    transparent: true,
    side: THREE.DoubleSide,
    uniforms: {
      map: { value: texture },
      keyColor: { value: new THREE.Color(key) },
      similarity: { value: similarity },
      smoothness: { value: smoothness },
      enabled: { value: 1 },
    },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `
      uniform sampler2D map; uniform vec3 keyColor; uniform float similarity; uniform float smoothness; uniform float enabled;
      varying vec2 vUv;
      vec2 toUV(vec3 c){ return vec2(c.r*-0.169 + c.g*-0.331 + c.b*0.5 + 0.5, c.r*0.5 + c.g*-0.419 + c.b*-0.081 + 0.5); }
      void main(){
        vec4 c = texture2D(map, vUv);
        float a = 1.0;
        if (enabled > 0.5) {
          float d = distance(toUV(c.rgb), toUV(keyColor));
          a = smoothstep(similarity, similarity + smoothness, d);
          // убираем зелёный ореол по краям
          float spill = clamp(c.g - max(c.r, c.b), 0.0, 1.0) * (1.0 - a);
          c.g -= spill * 0.8;
        }
        if (a < 0.02) discard;
        gl_FragColor = vec4(c.rgb, c.a * a);
        #include <colorspace_fragment>
      }`,
  });
}

/** Плоскость-голограмма из видео (File/URL) или canvas. Высота по умолчанию 1.7 м. */
export async function createHologram(source, opts = {}) {
  let tex, w, h, video = null, animate = null;
  if (source instanceof HTMLCanvasElement) {
    tex = new THREE.CanvasTexture(source);
    w = source.width; h = source.height;
    animate = opts.animate;
  } else {
    video = document.createElement('video');
    video.src = typeof source === 'string' ? source : URL.createObjectURL(source);
    video.loop = true; video.muted = true; video.playsInline = true;
    await new Promise((res, rej) => { video.onloadedmetadata = res; video.onerror = () => rej(new Error('Видео не открылось')); });
    await video.play().catch(() => {});
    tex = new THREE.VideoTexture(video);
    w = video.videoWidth; h = video.videoHeight;
  }
  tex.colorSpace = THREE.SRGBColorSpace;
  const height = opts.height ?? 1.7;
  const geo = new THREE.PlaneGeometry(height * (w / h), height);
  geo.translate(0, height / 2, 0);
  const mesh = new THREE.Mesh(geo, chromaMaterial(tex, opts));
  mesh.name = opts.name || 'Голограмма';
  mesh.userData.hologram = { video, animate, tex };
  mesh.onBeforeRender = () => { if (animate) { animate(performance.now() / 1000); tex.needsUpdate = true; } };
  return mesh;
}

/** Встроенные анимированные голограммы на зелёном фоне — рисуются кодом. */
export const HOLOGRAM_SAMPLES = [
  { id: 'orbit', name: 'Атом', draw: drawAtom },
  { id: 'globe', name: 'Глобус', draw: drawGlobe },
  { id: 'text', name: 'Бегущая надпись', draw: drawTicker },
  { id: 'flame', name: 'Огонь', draw: drawFlame },
];

export function sampleCanvas(sample) {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 512;
  const g = c.getContext('2d');
  const animate = (t) => { g.fillStyle = '#00ff00'; g.fillRect(0, 0, 512, 512); sample.draw(g, t); };
  animate(0);
  return { canvas: c, animate };
}

function drawAtom(g, t) {
  g.save(); g.translate(256, 256);
  g.fillStyle = '#ffb547'; g.beginPath(); g.arc(0, 0, 34, 0, 7); g.fill();
  g.strokeStyle = '#5ad2ff'; g.lineWidth = 6;
  for (let i = 0; i < 3; i++) {
    g.save(); g.rotate(i * Math.PI / 3);
    g.beginPath(); g.ellipse(0, 0, 200, 70, 0, 0, 7); g.stroke();
    const a = t * (1.5 + i * 0.4) + i;
    g.fillStyle = '#ffffff'; g.beginPath(); g.arc(Math.cos(a) * 200, Math.sin(a) * 70, 14, 0, 7); g.fill();
    g.restore();
  }
  g.restore();
}

function drawGlobe(g, t) {
  g.save(); g.translate(256, 256);
  g.fillStyle = '#1d4f91'; g.beginPath(); g.arc(0, 0, 190, 0, 7); g.fill();
  g.strokeStyle = '#7fd3ff'; g.lineWidth = 3;
  for (let i = -2; i <= 2; i++) { g.beginPath(); g.ellipse(0, i * 70, Math.sqrt(190 * 190 - (i * 70) ** 2), 14, 0, 0, 7); g.stroke(); }
  for (let i = 0; i < 6; i++) {
    const k = Math.cos(t * 0.8 + i * Math.PI / 6);
    g.beginPath(); g.ellipse(0, 0, Math.abs(k) * 190, 190, 0, 0, 7); g.stroke();
  }
  g.restore();
}

function drawTicker(g, t) {
  g.fillStyle = '#111'; g.fillRect(0, 196, 512, 120);
  g.fillStyle = '#ffb547'; g.font = 'bold 84px sans-serif'; g.textBaseline = 'middle';
  const text = 'ОРБИТА 3D · AR · ';
  const w = g.measureText(text).width;
  const x = -((t * 160) % w);
  for (let k = 0; k < 3; k++) g.fillText(text, x + k * w, 258);
}

function drawFlame(g, t) {
  for (let i = 0; i < 60; i++) {
    const p = ((i * 0.137 + t * 0.6) % 1);
    const x = 256 + Math.sin(i * 12.9 + t * 3) * 70 * (1 - p);
    const y = 470 - p * 380;
    const r = 70 * (1 - p) + 8;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, `rgba(255,${200 - p * 150},60,0.9)`);
    grad.addColorStop(1, 'rgba(255,60,0,0)');
    g.fillStyle = grad; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill();
  }
}

/** Карточка AR: текст, фото или видео на плоскости (размеры в метрах). */
export async function createCard({ text, image, video, color = '#ffb547', bg = '#161a21', width = 0.6 }) {
  let tex, aspect = 1, vid = null;
  if (video) {
    vid = document.createElement('video');
    vid.src = URL.createObjectURL(video); vid.loop = true; vid.muted = true; vid.playsInline = true;
    await new Promise((res, rej) => { vid.onloadedmetadata = res; vid.onerror = () => rej(new Error('Видео не открылось')); });
    await vid.play().catch(() => {});
    tex = new THREE.VideoTexture(vid);
    aspect = vid.videoHeight / vid.videoWidth;
  } else if (image) {
    const url = URL.createObjectURL(image);
    tex = await new THREE.TextureLoader().loadAsync(url);
    aspect = tex.image.height / tex.image.width;
  } else {
    const c = document.createElement('canvas');
    const g = c.getContext('2d');
    c.width = 1024;
    const lines = wrapText(g, text || '', 900, 'bold 72px sans-serif');
    c.height = Math.max(256, lines.length * 90 + 120);
    g.fillStyle = bg; roundRect(g, 0, 0, c.width, c.height, 60); g.fill();
    g.strokeStyle = color; g.lineWidth = 10; roundRect(g, 5, 5, c.width - 10, c.height - 10, 56); g.stroke();
    g.fillStyle = color; g.font = 'bold 72px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    lines.forEach((l, i) => g.fillText(l, 512, 60 + 45 + i * 90 + (c.height - 120 - lines.length * 90) / 2));
    tex = new THREE.CanvasTexture(c);
    aspect = c.height / c.width;
  }
  tex.colorSpace = THREE.SRGBColorSpace;
  const geo = new THREE.PlaneGeometry(width, width * aspect);
  geo.translate(0, (width * aspect) / 2 + 0.02, 0);
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide, transparent: true }));
  mesh.name = text ? `«${text.slice(0, 20)}»` : video ? 'Видео-карточка' : 'Фото-карточка';
  mesh.userData.card = { video: vid };
  return mesh;
}

function wrapText(g, text, maxW, font) {
  g.font = font;
  const out = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const t = line ? `${line} ${word}` : word;
      if (g.measureText(t).width > maxW && line) { out.push(line); line = word; } else line = t;
    }
    out.push(line);
  }
  return out.slice(0, 12);
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
