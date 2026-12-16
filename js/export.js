import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { OBJExporter } from 'three/addons/exporters/OBJExporter.js';
import { GIFEncoder, quantize, applyPalette } from 'gifenc';

export const ASPECTS = { '9:16': [9, 16], '1:1': [1, 1], '16:9': [16, 9] };

export function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

export function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] || '');
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

/** Поделиться через системное меню, иначе — скачать. В APK файл сохраняется в «Загрузки/Орбита 3D». */
export async function shareOrDownload(blob, name, title = 'Орбита 3D') {
  const android = window.OrbitaAndroid;
  if (android) {
    const b64 = await blobToBase64(blob);
    const type = blob.type || 'application/octet-stream';
    return android.saveFile(name, type, b64) ? 'saved' : (android.shareFile(name, type, b64) ? 'shared' : 'failed');
  }
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title }); return 'shared'; }
    catch (e) { if (e.name === 'AbortError') return 'cancelled'; }
  }
  download(blob, name);
  return 'downloaded';
}

/** Снимок экрана: scale — множитель к текущему размеру, maxSide — ограничение (4K = 3840). */
export async function screenshot(viewer, { scale = 1, transparent = false, longSide } = {}) {
  const rect = viewer.canvas.getBoundingClientRect();
  let w = rect.width * scale, h = rect.height * scale;
  if (longSide) { const k = longSide / Math.max(rect.width, rect.height); w = rect.width * k; h = rect.height * k; }
  const max = viewer.renderer.capabilities.maxTextureSize;
  const k = Math.min(1, max / Math.max(w, h));
  return viewer.snapshot({ width: Math.round(w * k), height: Math.round(h * k), transparent });
}

/** Крутит модель на 360° и записывает видео WebM/MP4 нужного формата. */
export async function recordTurntable(viewer, { aspect = '1:1', seconds = 6, longSide = 1080, onProgress } = {}) {
  const [aw, ah] = ASPECTS[aspect];
  const w = Math.round(aw >= ah ? longSide : longSide * aw / ah / 2) * 2;
  const h = Math.round(ah >= aw ? longSide : longSide * ah / aw / 2) * 2;
  const mime = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported?.(m));
  if (!mime) throw new Error('Браузер не умеет записывать видео с холста');
  return withOffscreenSize(viewer, w, h, async () => {
    const stream = viewer.canvas.captureStream(30);
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const done = new Promise((res) => { rec.onstop = res; });
    const start0 = viewer.stand.rotation.y;
    const auto = viewer.autoRotate;
    viewer.autoRotate = false;
    rec.start();
    const t0 = performance.now();
    await new Promise((res) => {
      const step = () => {
        const k = Math.min(1, (performance.now() - t0) / (seconds * 1000));
        viewer.stand.rotation.y = start0 + k * Math.PI * 2;
        onProgress?.(k);
        if (k < 1) requestAnimationFrame(step); else res();
      };
      step();
    });
    rec.stop();
    await done;
    viewer.stand.rotation.y = start0;
    viewer.autoRotate = auto;
    const type = mime.split(';')[0];
    return new Blob(chunks, { type });
  });
}

/** Зацикленный GIF с вращением модели. */
export async function recordGif(viewer, { aspect = '1:1', frames = 40, longSide = 480, delay = 70, transparent = false, onProgress } = {}) {
  const [aw, ah] = ASPECTS[aspect];
  const w = Math.round(aw >= ah ? longSide : longSide * aw / ah);
  const h = Math.round(ah >= aw ? longSide : longSide * ah / aw);
  const start0 = viewer.stand.rotation.y;
  const auto = viewer.autoRotate;
  viewer.autoRotate = false;
  const gif = GIFEncoder();
  const tmp = document.createElement('canvas');
  tmp.width = w; tmp.height = h;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  try {
    for (let i = 0; i < frames; i++) {
      viewer.stand.rotation.y = start0 + (i / frames) * Math.PI * 2;
      const blob = await viewer.snapshot({ width: w, height: h, transparent });
      const bmp = await createImageBitmap(blob);
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(bmp, 0, 0);
      const { data } = ctx.getImageData(0, 0, w, h);
      const palette = quantize(data, 256, { format: transparent ? 'rgba4444' : 'rgb565', oneBitAlpha: transparent });
      const index = applyPalette(data, palette, transparent ? 'rgba4444' : 'rgb565');
      const tIdx = transparent ? palette.findIndex((c) => c[3] === 0) : -1;
      gif.writeFrame(index, w, h, { palette, delay, transparent: tIdx >= 0, transparentIndex: Math.max(tIdx, 0), repeat: 0 });
      onProgress?.((i + 1) / frames);
      await new Promise((r) => setTimeout(r, 0));
    }
  } finally {
    viewer.stand.rotation.y = start0;
    viewer.autoRotate = auto;
  }
  gif.finish();
  return new Blob([gif.bytes()], { type: 'image/gif' });
}

async function withOffscreenSize(viewer, w, h, fn) {
  const r = viewer.renderer;
  const old = r.getSize(new THREE.Vector2());
  const ratio = r.getPixelRatio();
  const aspect = viewer.camera.aspect;
  const style = viewer.canvas.getAttribute('style') || '';
  // Холст на время записи получает точный размер кадра; на экране он вписан с сохранением пропорций.
  r.setPixelRatio(1);
  r.setSize(w, h, false);
  viewer.canvas.style.objectFit = 'contain';
  viewer.camera.clearViewOffset();
  viewer.camera.aspect = w / h;
  viewer.camera.updateProjectionMatrix();
  viewer.lockSize = true;
  try { return await fn(); }
  finally {
    viewer.lockSize = false;
    r.setPixelRatio(ratio);
    r.setSize(old.x, old.y, false);
    viewer.canvas.setAttribute('style', style);
    viewer.camera.aspect = aspect;
    viewer.resize();
  }
}

/** Экспорт модели в GLB / STL / OBJ (с учётом поворота «вверх»). */
export async function exportModel(viewer, format) {
  const src = viewer.root;
  if (format === 'glb') {
    const exporter = new GLTFExporter();
    const clips = viewer.actions.map((a) => a.getClip());
    const buf = await exporter.parseAsync(src, { binary: true, animations: clips, onlyVisible: true });
    return new Blob([buf], { type: 'model/gltf-binary' });
  }
  if (format === 'stl') {
    // STL для печати: ось Z вверх, единицы файла.
    const tmp = new THREE.Group();
    const copy = src.clone();
    copy.position.set(0, 0, 0);
    tmp.add(copy);
    tmp.rotation.x = Math.PI / 2;
    tmp.updateMatrixWorld(true);
    const data = new STLExporter().parse(tmp, { binary: true });
    return new Blob([data], { type: 'model/stl' });
  }
  if (format === 'obj') {
    const text = new OBJExporter().parse(src);
    return new Blob([text], { type: 'text/plain' });
  }
  throw new Error('Неизвестный формат');
}
